import { encodeBigQueryAlias } from "@adapters/databases/bigquery/identifiers";
import { createClient } from "@drivers/bigquery";
import {
  FeatureNotSupportedError,
  UnsupportedOperationError,
  VibORMErrorCode,
} from "@errors";
import { s } from "@schema";
import { permissions } from "@src/permissions";
import { softDelete } from "@src/soft-delete";
import { v } from "@src/validation";
import { expect, it } from "vitest";

const INVALID_BQ_ALIAS = /`\$(?:rn|k\d+|o\d+|access)`/;
const BOUNDED_ALIAS = /^__vba_x\d+$/;
const JSON_AGG_ALIAS = /JSON_OBJECT\(.+\) AS `(__vba_x\d+)`/;
const TRAILING_BOUNDED_ALIAS = /AS `(__vba_x\d+)`$/;
const author = s.model({
  id: s.int().id(),
  name: s.string(),
  posts: s.toMany(() => post),
});
const post = s.model({
  id: s.int().id(),
  authorId: s.int(),
  author: s
    .toOne(() => author)
    .fields("authorId")
    .references("id"),
  views: s.bigInt(),
  price: s.decimal({ precision: 20, scale: 2 }),
  created: s.dateTime(),
  deletedAt: s.dateTime().nullable(),
  tags: s.string().array(),
  bytes: s.blob().nullable(),
  data: s.json(),
  details: s.json(),
  place: s.point(),
  rating: s.number(),
  local: s.dateTime({ db: "bigquery", type: "DATETIME" }),
  locals: s.dateTime({ db: "bigquery", type: "DATETIME" }).array(),
  tiny: s.decimal({ precision: 38, scale: 37 }),
  amount: s.decimal({ precision: 38, scale: 9 }),
});
const options = {
  projectId: "my-project",
  dataset: "sales",
  token: "t",
  schema: { author, post },
};
function client() {
  const statements: string[] = [];
  const answers: unknown[] = [];
  const db = createClient({
    ...options,
    fetch: async (_, init) => {
      statements.push(JSON.parse(String(init.body)).query);
      return Response.json(answers.shift() ?? { jobComplete: true });
    },
  });
  return { db, statements, answers };
}
type Fields = {
  [name: string]: string | { type: string; mode?: string; fields?: Fields };
};
function columns(fields: Fields): unknown[] {
  return Object.entries(fields).map(([name, field]) =>
    typeof field === "string"
      ? { name, type: field }
      : { name, ...field, fields: field.fields && columns(field.fields) }
  );
}
const row = (...values: unknown[]) => ({ f: values.map((v) => ({ v })) });
function answer(fields: Fields, ...values: unknown[]) {
  return {
    jobComplete: true,
    schema: { fields: columns(fields) },
    rows: [row(...values)],
  };
}

it("reads exact nested projections and applies extension domains inside the page", async () => {
  const { db, statements, answers } = client();
  const extended = db.$extends(
    softDelete({ models: { post: { deletedAt: "deletedAt" } } })
  );
  answers.push(
    answer(
      {
        id: "INT64",
        name: "STRING",
        posts: {
          type: "RECORD",
          mode: "REPEATED",
          fields: { views: "STRING", price: "STRING", created: "TIMESTAMP" },
        },
      },
      "1",
      "Ada",
      [{ v: row("9007199254740993", "1.20", "1704164645123456") }]
    )
  );
  const [found] = await extended.author.findMany({
    include: {
      posts: {
        select: { views: true, price: true, created: true },
        orderBy: { views: "desc" },
        take: 2,
        skip: 1,
      },
    },
  });
  expect(found?.posts[0]?.views).toBe(9007199254740993n);
  expect(String(found?.posts[0]?.price)).toBe("1.2");
  expect(found?.posts[0]?.created).toEqual(
    new Date("2024-01-02T03:04:05.123Z")
  );
  const text = statements[0]!;
  for (const sql of [
    "`my-project`.`sales`.`author`",
    "ROW_NUMBER() OVER (PARTITION BY",
    "SELECT * FROM (",
    "ARRAY_AGG(STRUCT(",
    "`deletedAt` IS NULL",
    "ORDER BY",
    "@p0",
  ])
    expect(text).toContain(sql);
  expect(text).not.toContain("QUALIFY");
  answers.push(
    answer(
      { id: "INTEGER", author: { type: "RECORD", fields: { name: "STRING" } } },
      "4",
      row("Ada")
    )
  );
  expect(
    await db.post.findUnique({
      where: { id: 4 },
      select: { id: true, author: { select: { name: true } } },
    })
  ).toEqual({ id: 4, author: { name: "Ada" } });
  expect(statements[1]).toContain(")[SAFE_OFFSET(0)]");
});
it("reads relation predicates, cursors, counts, existence, groups and aggregates", async () => {
  const { db, statements, answers } = client();
  answers.push(
    answer({ _count: "INT64" }, "3"),
    answer({ _count: "BOOL" }, "true"),
    answer({ authorId: "INT64", _count: "INTEGER" }, "3", "2"),
    answer(
      { _avg: "JSON", _sum: "JSON" },
      '{"price":"1.25"}',
      '{"views":"9007199254740993"}'
    )
  );
  expect(
    await db.author.count({
      where: {
        posts: {
          some: { views: { gt: 0n } },
          none: { id: 0 },
          every: { id: { gt: 0 } },
        },
      },
    })
  ).toBe(3);
  expect(statements[0]).toContain("EXISTS");
  expect(
    await db.post.exist({ where: { author: { is: { name: "Ada" } } } })
  ).toBe(true);
  expect(await db.post.groupBy({ by: ["authorId"], _count: true })).toEqual([
    { authorId: 3, _count: 2 },
  ]);
  expect(statements[2]).toContain("GROUP BY");
  const totals = await db.post.aggregate({
    _avg: { price: true },
    _sum: { views: true },
  });
  expect(totals._sum.views).toBe(9007199254740993n);
  expect(String(totals._avg.price)).toBe("1.25");
  expect(
    await db.author.findFirst({ cursor: { id: 1 }, orderBy: { id: "asc" } })
  ).toBeNull();
  await db.author.findMany({ distinct: ["name"] });
  expect(statements.at(-1)).toContain("ROW_NUMBER()");
});
it("renders only actual holes and refuses ambiguous raw bindings", async () => {
  const { db, statements } = client();
  await db.$queryRaw`SELECT '?' AS a, ${"x"} AS b, ${42} AS c /* ? */`;
  expect(statements).toEqual(["SELECT '?' AS a, @p0 AS b, @p1 AS c /* ? */"]);
  for (const x of [null, []])
    await expect(db.$queryRaw`SELECT ${x}`).rejects.toMatchObject({
      code: VibORMErrorCode.INVALID_INPUT,
    });
  expect(statements).toHaveLength(1);
});
it("refuses writes, transactions, unsupported pages and schema views before HTTP", async () => {
  const { db, statements } = client();
  for (const op of [
    db.author.create({ data: { id: 1, name: "Ada" } }),
    db.author.createMany({ data: [{ id: 1, name: "Ada" }] }),
    db.author.update({ where: { id: 1 }, data: { name: "a" } }),
    db.author.update({
      where: { id: 1 },
      data: { posts: { deleteMany: { views: 0n } } },
    }),
    db.author.delete({ where: { id: 1 } }),
    db.author.updateMany({ data: { name: "a" } }),
    db.author.deleteMany({}),
    db.author.upsert({
      where: { id: 1 },
      create: { id: 1, name: "a" },
      update: { name: "b" },
    }),
    db.$executeRaw`DELETE FROM t`,
    db.$executeRawUnsafe("DELETE FROM t"),
  ])
    await expect(op).rejects.toThrow(FeatureNotSupportedError);
  await expect(
    db.$transaction(async (tx) => tx.author.count())
  ).rejects.toThrow("lacks callback transactions");
  await expect(db.$transaction([db.author.count()])).rejects.toThrow(
    "lacks transactions"
  );
  for (const op of [
    db.author.findMany({ include: { posts: { cursor: { id: 1 } } } }),
    db.author.findMany({ cursor: { id: 1 }, orderBy: { name: "desc" } }),
    db.author.findMany({ include: { posts: { distinct: ["id"] } } }),
  ])
    await expect(op).rejects.toThrow(UnsupportedOperationError);
  const recent = s.view(() => post, { select: { id: true } }).map("recent");
  expect(() =>
    createClient({ ...options, schema: { author, post, recent } })
  ).toThrow(FeatureNotSupportedError);
  expect(statements).toEqual([]);
});

it("keeps typed STRUCT values exact in model JSON and native in raw results", async () => {
  const result = {
    jobComplete: true,
    schema: {
      fields: [
        {
          name: "data",
          type: "RECORD",
          mode: "REPEATED",
          fields: [
            { name: "id", type: "INTEGER" },
            { name: "bytes", type: "BYTES" },
          ],
        },
      ],
    },
    rows: [
      {
        f: [{ v: [{ v: { f: [{ v: "9007199254740993" }, { v: "AA==" }] } }] }],
      },
    ],
  };
  const db = createClient({
    ...options,
    schema: { example: s.model({ data: s.json() }).readOnly() },
    fetch: async () => Response.json(result),
  });
  expect(await db.example.findFirst()).toEqual({
    data: [{ id: "9007199254740993", bytes: "AA==" }],
  });
  expect(await db.$queryRaw`SELECT data FROM example`).toEqual([
    { data: [{ id: 9007199254740993n, bytes: new Uint8Array([0]) }] },
  ]);
});

it("orders nullable relation terms in a window and compares array contents", async () => {
  const { db, statements } = client();
  await db.author.findMany({
    include: {
      posts: {
        where: { tags: { equals: ["one"] } },
        orderBy: { deletedAt: "desc" },
      },
    },
  });
  const sql = statements[0]!;
  expect(sql).toContain("TO_HEX(");
  expect(sql).toContain("ROW_NUMBER()");
  expect(sql).toContain("NULLS");
  expect(sql).toContain("TO_JSON_STRING(ARRAY(");
});

it("decodes raw microseconds and civil time through the model's DateTime codec", async () => {
  const record = s.model({
    id: s.int().id(),
    at: s.dateTime(),
    civil: s.dateTime(),
    day: s.date(),
    time: s.time(),
    cost: s.decimal({ precision: 77, scale: 38 }),
    pic: s.blob(),
  });
  const maximum =
    "578960446186580977117854925043439539266.34992332820282019728792003956564819967";
  const db = createClient({
    ...options,
    schema: { record },
    fetch: async () =>
      Response.json(
        answer(
          {
            id: "INT64",
            at: "TIMESTAMP",
            civil: "DATETIME",
            day: "DATE",
            time: "TIME",
            cost: "STRING",
            pic: "BYTES",
          },
          "4",
          "-1",
          "2025-11-05T12:23:04.123456",
          "2026-02-01",
          "21:04:13.480000",
          maximum,
          "AP8="
        )
      ),
  });
  const found = await db.record.findFirst();
  expect(found).toMatchObject({
    id: 4,
    at: new Date(-1),
    civil: new Date("2025-11-05T12:23:04.123Z"),
    day: new Date("2026-02-01T00:00:00Z"),
    time: "21:04:13.48",
    pic: new Uint8Array([0, 255]),
  });
  expect(String(found?.cost)).toBe(maximum);
});

it("compares JSON values and arrays directly at the selected path", async () => {
  const { db, statements } = client();
  await db.post.findMany({
    where: { data: { path: ["items", "0"], equals: { code: 1 } } },
  });
  await db.post.findMany({
    where: { data: { path: ["tags"], array_contains: ["blue"] } },
  });
  expect(statements[0]).toContain(
    "TO_JSON_STRING(((`q0`.`data`)[@p0])[@p1]) = TO_JSON_STRING(PARSE_JSON(@p2))"
  );
  expect(statements[1]).toContain("JSON_TYPE((`q0`.`data`)[@p0]) = 'array'");
  expect(statements[1]).toContain("JSON_QUERY_ARRAY((`q0`.`data`)");
  for (const statement of statements)
    expect(statement).not.toContain("JSON_QUERY(");
});

it("uses UTC civil operands for DATETIME and its list members only", async () => {
  const { db, statements } = client();
  const at = new Date("2026-03-04T05:06:07Z");
  await db.post.findMany({
    where: { local: { gte: at }, created: { lt: at }, locals: { has: at } },
  });
  expect(statements[0]).toContain("`local` >= DATETIME(@p0, 'UTC')");
  expect(statements[0]).toContain("`created` < @p1");
  expect(statements[0]).toContain("CAST(DATETIME(@p2, 'UTC') AS STRING)");
  for (const locals of [
    { equals: [at] },
    { hasSome: [at] },
    { hasEvery: [at] },
  ]) {
    await db.post.findMany({ where: { locals } });
    expect(statements.at(-1)).toContain(
      "ARRAY(SELECT DATETIME(CAST(x AS TIMESTAMP), 'UTC') FROM UNNEST(@p0)"
    );
  }
});

it("preserves native records through includes and deeper singular relations", async () => {
  const { db, statements, answers } = client();
  const fields = {
    small: "INT64",
    id: "INT64",
    cost: "NUMERIC",
    total: "BIGNUMERIC",
    raw: "BYTES",
  };
  const data = { type: "RECORD", fields };
  const postFields = {
    data,
    details: { ...data, mode: "REPEATED" },
    bytes: "STRING",
    place: "JSON",
    author: { type: "RECORD", fields: { id: "INTEGER" } },
  };
  const expected = {
    small: "1",
    id: "9007199254740993",
    cost: "12.30",
    total: "123456789012345678901234567890.1",
    raw: "AP8=",
  };
  const record = row(...Object.values(expected));
  const values = [record, [{ v: record }]];
  const place = { longitude: 1.5, latitude: -2.25 };
  const posts = { type: "RECORD", mode: "REPEATED", fields: postFields };
  answers.push(
    answer({ data, details: postFields.details }, ...values),
    answer({ id: "INT64", name: "STRING", posts }, "1", "Ada", [
      { v: row(...values, "00ff", JSON.stringify(place), row("1")) },
    ]),
    answer({ posts }, []),
    answer({ author: postFields.author }, null)
  );
  const direct = await db.post.findFirst({
    select: { data: true, details: true },
  });
  expect(direct).toEqual({ data: expected, details: [expected] });
  const [found] = await db.author.findMany({
    include: {
      posts: {
        select: {
          data: true,
          details: true,
          bytes: true,
          place: true,
          author: { select: { id: true } },
        },
      },
    },
  });
  expect(found?.posts).toEqual([
    { ...direct, bytes: new Uint8Array([0, 255]), place, author: { id: 1 } },
  ]);
  expect(statements[1]?.match(/ARRAY_AGG\(STRUCT\(/g)).toHaveLength(2);
  expect(statements[1]).toContain(".`data` AS `data`");
  expect(statements[1]).toContain(".`id` AS `id`");
  expect(statements[1]).toContain("TO_HEX(");
  expect(statements[1]).toContain("[SAFE_OFFSET(0)]");
  expect(statements[1]).toContain(", [])");
  expect(
    await db.author.findMany({ select: { posts: { select: { data: true } } } })
  ).toEqual([{ posts: [] }]);
  expect(
    await db.post.findMany({ select: { author: { select: { id: true } } } })
  ).toEqual([{ author: null }]);
});

it("guards point coordinates at the root and inside a page before extracting them", async () => {
  const { db, statements, answers } = client();
  const gated = db
    .$extends(
      permissions({
        actor: v.object({ userId: v.number() }),
        models: {
          author: { read: true },
          post: {
            actions: { read: [], full: ["read"] },
            operations: { read: "read" },
            read: true,
            full: { authorId: { actor: "userId" } },
            fields: { place: { read: "full" } },
          },
        },
      })
    )
    .$as({ userId: 1 });
  const encodedGate = encodeBigQueryAlias("0viborm_gate:0");
  await gated.post.findMany({ select: { place: true } });
  const fields = { place: "JSON", [encodedGate]: "BOOL" };
  answers.push(
    answer({ posts: { type: "RECORD", mode: "REPEATED", fields } }, [
      { v: row('{"longitude":1,"latitude":2}', "true") },
    ])
  );
  expect(
    await gated.author.findMany({
      select: { posts: { select: { place: true } } },
    })
  ).toEqual([{ posts: [{ place: { longitude: 1, latitude: 2 } }] }]);
  answers.push(
    answer({ posts: { type: "RECORD", mode: "REPEATED", fields } }, [
      { v: row(null, "false") },
    ])
  );
  await expect(
    gated.author.findMany({ select: { posts: { select: { place: true } } } })
  ).rejects.toThrow("is not readable on a returned row");
  for (const statement of statements) {
    expect(statement).toContain("ST_X(CASE WHEN");
    expect(statement).toContain("ST_Y(CASE WHEN");
    expect(statement).toContain(".`place` ELSE NULL END");
  }
  expect(statements[1]).toContain(`AS \`${encodedGate}\``);
  expect(statements[1]).toContain("LEFT JOIN (SELECT ");
  expect(statements[1]).toContain("GROUP BY ");
  expect(statements[1]).not.toMatch(INVALID_BQ_ALIAS);
});

it("encodes $access and uses non-correlated LEFT JOINs for nested relations", async () => {
  const { db, statements, answers } = client();
  const encodedAccess = encodeBigQueryAlias("$access");
  const scoped = db
    .$extends(
      permissions({
        actor: v.object({ userId: v.number() }),
        models: {
          author: { read: true },
          post: {
            read: true,
            update: { authorId: { actor: "userId" } },
          },
        },
      })
    )
    .$as({ userId: 1 });
  answers.push(
    answer(
      { id: "INT64", [encodedAccess]: "JSON" },
      "1",
      '{"read":true,"update":true}'
    )
  );
  expect(
    await scoped.post.findMany({ select: { id: true, $access: true } })
  ).toEqual([{ id: 1, $access: { read: true, update: true } }]);
  expect(statements[0]).toContain(`AS \`${encodedAccess}\``);
  expect(statements[0]).not.toContain("AS `$access`");
  answers.push(
    answer(
      {
        id: "INT64",
        posts: {
          type: "RECORD",
          mode: "REPEATED",
          fields: { id: "INT64", [encodedAccess]: "JSON" },
        },
      },
      "1",
      [{ v: row("2", '{"read":true,"update":false}') }]
    )
  );
  expect(
    await scoped.author.findMany({
      select: {
        id: true,
        posts: {
          orderBy: { id: "desc" },
          take: 1,
          select: { id: true, $access: true },
        },
      },
    })
  ).toEqual([
    { id: 1, posts: [{ id: 2, $access: { read: true, update: false } }] },
  ]);
  expect(statements[1]).toContain("LEFT JOIN (SELECT ");
  expect(statements[1]).toContain("`__vba_rn`");
  expect(statements[1]).toContain(`AS \`${encodedAccess}\``);
  expect(statements[1]).not.toMatch(INVALID_BQ_ALIAS);
  answers.push(
    answer(
      {
        id: "INT64",
        [encodedAccess]: "JSON",
        author: { type: "RECORD", fields: { name: "STRING" } },
      },
      "1",
      '{"read":true,"update":true}',
      row("Ada")
    )
  );
  expect(
    await scoped.post.findMany({
      distinct: ["authorId"],
      orderBy: [{ author: { name: "asc" } }, { id: "asc" }],
      select: { id: true, $access: true, author: { select: { name: true } } },
    })
  ).toEqual([
    {
      id: 1,
      $access: { read: true, update: true },
      author: { name: "Ada" },
    },
  ]);
  expect(statements[2]).toContain(
    `SELECT \`id\`, \`${encodedAccess}\`, \`author\` FROM (`
  );
  expect(statements[2]).not.toContain("`$access`");
});

it("preserves stored STRUCT __vba_* members and avoids case-insensitive and paging alias collisions", async () => {
  const encodedAccess = encodeBigQueryAlias("$access");
  const mixedAccess = "__VBA_24616363657373";
  expect(encodedAccess.toUpperCase()).toBe(mixedAccess);
  const encodedMixed = encodeBigQueryAlias(mixedAccess);
  const encodedK0 = encodeBigQueryAlias("__vba_k0");
  const encodedRn = encodeBigQueryAlias("__vba_rn");
  const encodedO0 = encodeBigQueryAlias("__vba_o0");
  const encodedIdAlias = encodeBigQueryAlias("__vba_6964");
  const owner = s.model({
    id: s.int().id(),
    meta: s.json(),
    items: s.toMany(() => item),
  });
  const item = s.model({
    id: s.int().id(),
    ownerId: s.int(),
    __vba_k0: s.string(),
    __vba_rn: s.string(),
    __vba_o0: s.string(),
    __VBA_24616363657373: s.string(),
    __vba_6964: s.json(),
    meta: s.json(),
    owner: s
      .toOne(() => owner)
      .fields("ownerId")
      .references("id"),
  });
  const statements: string[] = [];
  const answers: unknown[] = [];
  const db = createClient({
    projectId: "proj",
    dataset: "ds",
    token: "tok",
    schema: { owner, item },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      statements.push(body.query);
      return Response.json(answers.shift() ?? answer({ id: "INT64" }));
    },
  })
    .$extends(
      permissions({
        actor: v.object({ id: v.number() }),
        models: {
          owner: { read: true },
          item: {
            read: true,
            update: { ownerId: { actor: "id" } },
          },
        },
      })
    )
    .$as({ id: 1 });

  const storedStructFields = {
    id: "INT64",
    __vba_6964: "INT64",
    raw: "BYTES",
    nested: {
      type: "RECORD",
      fields: { id: "STRING", __vba_6964: "STRING" },
    },
  };
  const storedStructRow = row("1", "9007199254740993", "AP8=", row("a", "b"));
  const expectedStruct = {
    id: "1",
    __vba_6964: "9007199254740993",
    raw: "AP8=",
    nested: { id: "a", __vba_6964: "b" },
  };
  answers.push(
    answer(
      {
        id: "INT64",
        meta: { type: "RECORD", fields: storedStructFields },
        items: {
          type: "RECORD",
          mode: "REPEATED",
          fields: {
            [encodedK0]: "STRING",
            [encodedRn]: "STRING",
            [encodedO0]: "STRING",
            [encodedMixed]: "STRING",
            [encodedIdAlias]: { type: "RECORD", fields: storedStructFields },
            meta: { type: "RECORD", fields: storedStructFields },
            [encodedAccess]: "JSON",
          },
        },
      },
      "1",
      storedStructRow,
      [
        {
          v: row(
            "k0-val",
            "rn-val",
            "o0-val",
            "mixed-val",
            storedStructRow,
            storedStructRow,
            '{"read":true,"update":true}'
          ),
        },
      ]
    )
  );
  const rows = await db.owner.findMany({
    select: {
      id: true,
      meta: true,
      items: {
        orderBy: { id: "asc" },
        take: 1,
        select: {
          __vba_k0: true,
          __vba_rn: true,
          __vba_o0: true,
          __VBA_24616363657373: true,
          __vba_6964: true,
          meta: true,
          $access: true,
        },
      },
    },
  });
  expect(rows).toEqual([
    {
      id: 1,
      meta: expectedStruct,
      items: [
        {
          __vba_k0: "k0-val",
          __vba_rn: "rn-val",
          __vba_o0: "o0-val",
          [mixedAccess]: "mixed-val",
          __vba_6964: expectedStruct,
          meta: expectedStruct,
          $access: { read: true, update: true },
        },
      ],
    },
  ]);
  expect(statements[0]).toContain(`AS \`${encodedK0}\``);
  expect(statements[0]).toContain(`AS \`${encodedRn}\``);
  expect(statements[0]).toContain(`AS \`${encodedO0}\``);
  expect(statements[0]).toContain(`AS \`${encodedMixed}\``);
  expect(statements[0]).toContain(`AS \`${encodedAccess}\``);
  expect(statements[0]).toContain("AS `__vba_k0`");
  expect(statements[0]).toContain("AS `__vba_rn`");
  answers.push(
    answer(
      { id: "INT64", meta: { type: "RECORD", fields: storedStructFields } },
      "1",
      storedStructRow
    ),
    answer(
      {
        id: "INT64",
        owner: {
          type: "RECORD",
          fields: {
            id: "INT64",
            meta: { type: "RECORD", fields: storedStructFields },
            [encodedAccess]: "JSON",
          },
        },
      },
      "2",
      row("1", storedStructRow, '{"read":true}')
    )
  );
  expect(await db.owner.findMany({ select: { id: true, meta: true } })).toEqual(
    [{ id: 1, meta: expectedStruct }]
  );
  expect(
    await db.item.findMany({
      select: {
        id: true,
        owner: { select: { id: true, meta: true, $access: true } },
      },
    })
  ).toEqual([
    {
      id: 2,
      owner: { id: 1, meta: expectedStruct, $access: { read: true } },
    },
  ]);
});

it("refuses un-partitionable distinct keys and un-groupable or un-orderable groupBy keys while allowing FLOAT64 groupBy", async () => {
  const { db, statements, answers } = client();
  for (const field of ["rating", "data", "tags"] as const) {
    await expect(
      db.post.findMany({
        distinct: ["authorId", field],
        select: { id: true },
      })
    ).rejects.toThrow(UnsupportedOperationError);
  }
  for (const field of ["data", "tags"] as const) {
    await expect(
      db.post.groupBy({ by: ["authorId", field], _count: true })
    ).rejects.toThrow(UnsupportedOperationError);
  }
  expect(statements).toEqual([]);

  // GoogleSQL permits GROUP BY and ORDER BY on FLOAT64.
  answers.push(answer({ rating: "FLOAT64", _count: "INT64" }, "4.5", "2"));
  expect(await db.post.groupBy({ by: ["rating"], _count: true })).toEqual([
    { rating: 4.5, _count: 2 },
  ]);
  expect(statements[0]).toContain("GROUP BY `q0`.`rating`");
});

it("encodes case-colliding aliases with bounded identifiers across flat reads, exist, distinct, groupBy, count and nested includes", async () => {
  const longLower =
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const longUpper =
    "Aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const parent = s.model({
    id: s.int().id(),
    items: s.toMany(() => item),
  });
  const item = s.model({
    id: s.int().id(),
    parentId: s.int(),
    parent: s
      .toOne(() => parent)
      .fields("parentId")
      .references("id"),
    b: s.string(),
    B: s.string().map("capital_b"),
    _SUM: s.string().map("sum_label"),
    _COUNT: s.string().map("count_label"),
    [longLower]: s.string().map("long_lower"),
    [longUpper]: s.string().map("long_upper"),
  });

  const statements: string[] = [];
  const nextAlias = (sql: string, col: string) => {
    const match = sql.match(new RegExp(`\`${col}\` AS \`(__vba_x\\d+)\``));
    expect(match?.[1]).toBeDefined();
    return match![1]!;
  };
  let aliases: {
    lowerB: string;
    upperB: string;
    upperSum: string;
    aggSum: string;
    aggCount: string;
    longLower: string;
    longUpper: string;
  } | null = null;

  const db = createClient({
    ...options,
    schema: { parent, item },
    fetch: async (_, init) => {
      const query = String(JSON.parse(String(init.body)).query);
      statements.push(query);
      if (statements.length === 1) {
        const lowerB = nextAlias(query, "b");
        const upperB = nextAlias(query, "capital_b");
        const longLo = nextAlias(query, "long_lower");
        const longHi = nextAlias(query, "long_upper");
        expect(lowerB).not.toBe(upperB);
        expect(longLo.length).toBeLessThanOrEqual(300);
        expect(longHi.length).toBeLessThanOrEqual(300);
        aliases = {
          lowerB,
          upperB,
          upperSum: "",
          aggSum: "",
          aggCount: "",
          longLower: longLo,
          longUpper: longHi,
        };
        return Response.json(
          answer(
            {
              [lowerB]: "STRING",
              [upperB]: "STRING",
              [longLo]: "STRING",
              [longHi]: "STRING",
            },
            "lo",
            "HI",
            "long-lo",
            "long-hi"
          )
        );
      }
      if (statements.length === 2) {
        return Response.json(
          answer({ [aliases!.longLower]: "STRING" }, "long-only")
        );
      }
      if (statements.length === 3) {
        return Response.json(
          answer(
            { [aliases!.lowerB]: "STRING", [aliases!.upperB]: "STRING" },
            "lo",
            "HI"
          )
        );
      }
      if (statements.length === 4) {
        const upperSum = nextAlias(query, "sum_label");
        const aggMatch = JSON_AGG_ALIAS.exec(query);
        expect(aggMatch?.[1]).toBeDefined();
        aliases!.upperSum = upperSum;
        aliases!.aggSum = aggMatch![1]!;
        return Response.json(
          answer(
            { [upperSum]: "STRING", [aliases!.aggSum]: "JSON" },
            "lbl",
            '{"id":3}'
          )
        );
      }
      if (statements.length === 5) {
        return Response.json(
          answer(
            { [aliases!.lowerB]: "INT64", [aliases!.upperB]: "INT64" },
            "2",
            "4"
          )
        );
      }
      if (statements.length === 6) {
        return Response.json(
          answer(
            {
              id: "INT64",
              items: {
                type: "RECORD",
                mode: "REPEATED",
                fields: {
                  [aliases!.lowerB]: "STRING",
                  [aliases!.upperB]: "STRING",
                },
              },
            },
            "1",
            [{ v: row("lo", "HI") }]
          )
        );
      }
      const countMatch = TRAILING_BOUNDED_ALIAS.exec(query);
      expect(countMatch?.[1]).toBeDefined();
      aliases!.aggCount = countMatch![1]!;
      return Response.json(
        answer(
          { [aliases!.aggCount]: "BOOL" },
          statements.length === 7 ? "true" : "false"
        )
      );
    },
  });

  expect(
    await db.item.findMany({
      select: { b: true, B: true, [longLower]: true, [longUpper]: true },
    })
  ).toEqual([
    { b: "lo", B: "HI", [longLower]: "long-lo", [longUpper]: "long-hi" },
  ]);
  expect(await db.item.findMany({ select: { [longLower]: true } })).toEqual([
    { [longLower]: "long-only" },
  ]);
  expect(
    await db.item.findMany({
      distinct: ["b", "B"],
      select: { b: true, B: true },
    })
  ).toEqual([{ b: "lo", B: "HI" }]);
  expect(await db.item.groupBy({ by: ["_SUM"], _sum: { id: true } })).toEqual([
    { _SUM: "lbl", _sum: { id: 3 } },
  ]);
  expect(await db.item.count({ select: { b: true, B: true } })).toEqual({
    b: 2,
    B: 4,
  });
  expect(
    await db.parent.findMany({
      select: { id: true, items: { select: { b: true, B: true } } },
    })
  ).toEqual([{ id: 1, items: [{ b: "lo", B: "HI" }] }]);
  expect(await db.item.exist()).toBe(true);
  expect(await db.parent.exist()).toBe(false);
  expect(aliases!.aggCount).toMatch(BOUNDED_ALIAS);
});

it("widens exact sums while floating sums stay on their split path", async () => {
  const { db, statements, answers } = client();
  const amount = "100000000000000000000000000000";
  answers.push(
    answer(
      { _sum: "JSON" },
      JSON.stringify({
        views: "10000000000000000000",
        amount,
        rating: [null, 1e-300],
      })
    )
  );
  const result = await db.post.aggregate({
    _sum: { views: true, amount: true, rating: true },
  });
  expect(result._sum.views).toBe(10_000_000_000_000_000_000n);
  expect(String(result._sum.amount)).toBe(amount);
  expect(result._sum.rating).toBe(1e-300);
  expect(statements[0]).toContain("SUM(CAST(`q0`.`views` AS BIGNUMERIC))");
  expect(statements[0]).toContain("SUM(CAST(`q0`.`amount` AS BIGNUMERIC))");
  expect(statements[0]).toContain("ABS(`q0`.`rating`)");
  expect(statements[0]).not.toContain("`rating` AS BIGNUMERIC");
});

it("keeps the scale-37 average above a false half tie without overflowing BIGNUMERIC sums", async () => {
  const { db, statements, answers } = client();
  // Six 1e-37 values and five zeros round up. AVG would first round to 5e-38.
  const tiny = `0.${"0".repeat(36)}1`;
  answers.push(answer({ _avg: "JSON" }, JSON.stringify({ tiny })));
  const result = await db.post.aggregate({ _avg: { tiny: true } });
  expect(String(result._avg.tiny)).toBe(tiny);
  expect(statements[0]).toContain(
    "SUM(DIV(CAST(`q0`.`tiny` AS BIGNUMERIC), BIGNUMERIC '10000000000000000000'))"
  );
  expect(statements[0]).toContain(
    "SUM(MOD(CAST(`q0`.`tiny` AS BIGNUMERIC), BIGNUMERIC '10000000000000000000'))"
  );
  expect(statements[0]).toContain(`BIGNUMERIC '${tiny}'`);
  expect(statements[0]).not.toContain("AVG(");
});
