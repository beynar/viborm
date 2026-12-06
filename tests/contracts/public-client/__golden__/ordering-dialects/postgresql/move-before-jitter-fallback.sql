UPDATE "public"."card" SET "rank" = ((SELECT CASE WHEN length(d.k) <= 64 AND (d.lo IS NULL OR d.lo < d.k) AND (d.hi IS NULL OR d.k < d.hi) THEN d.k END FROM (SELECT c.lo, c.hi, CASE
    WHEN c.hi IS NULL THEN NULL
    WHEN (c.lo IS NOT NULL AND c.il IS NULL) OR (c.hi IS NOT NULL AND c.ih IS NULL) THEN NULL
    WHEN c.lo IS NULL AND c.hi IS NULL THEN ('10' || $1)
    WHEN c.hi IS NULL THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT CASE WHEN c.il < 0 THEN 0 ELSE c.il + 1 END AS n OFFSET 0) AS e) || $2)
    WHEN c.lo IS NULL THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT c.ih - 1 AS n OFFSET 0) AS e) || $3)
    WHEN NOT (c.lo < c.hi) THEN NULL
    WHEN c.ih - c.il >= 2 THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT c.il + 1 AS n OFFSET 0) AS e) || $4)
    WHEN substr(c.hi, 1, length(c.lo)) = c.lo THEN CASE WHEN ltrim(substr(c.hi, length(c.lo) + 1), '0') = '' THEN NULL ELSE (c.lo || substr('0000000000000000000000000000000000000000000000000000000000000000', 1, length(substr(c.hi, length(c.lo) + 1)) - length(ltrim(substr(c.hi, length(c.lo) + 1), '0')) + 1) || $5) END
    ELSE (c.lo || $6)
  END AS k FROM (SELECT b.lo, b.hi, CASE
    WHEN b.lo IS NULL OR NOT (b.lo ~ '^[0-9]{2,}$') THEN NULL
    WHEN substr(b.lo, 1, 1) = '0' THEN
      CASE
        WHEN CAST(substr(b.lo, 2, 1) AS integer) < 9
          AND length(b.lo) >= 2 + 9 - CAST(substr(b.lo, 2, 1) AS integer)
          AND (length(b.lo) = 2 + 9 - CAST(substr(b.lo, 2, 1) AS integer) OR substr(b.lo, length(b.lo), 1) <> '0')
          AND CAST(substr(b.lo, 3, 9 - CAST(substr(b.lo, 2, 1) AS integer)) AS bigint) >= 1
          AND CAST(substr(b.lo, 3, 9 - CAST(substr(b.lo, 2, 1) AS integer)) AS bigint) <= 9 * CAST(substr('1000000000', 1, 9 - CAST(substr(b.lo, 2, 1) AS integer)) AS bigint)
        THEN CAST(substr(b.lo, 3, 9 - CAST(substr(b.lo, 2, 1) AS integer)) AS bigint) - CAST(substr('1000000000', 1, 10 - CAST(substr(b.lo, 2, 1) AS integer)) AS bigint)
        ELSE NULL
      END
    ELSE
      CASE
        WHEN length(b.lo) >= 1 + CAST(substr(b.lo, 1, 1) AS integer)
          AND (CAST(substr(b.lo, 1, 1) AS integer) = 1 OR substr(b.lo, 2, 1) <> '0')
          AND (length(b.lo) = 1 + CAST(substr(b.lo, 1, 1) AS integer) OR substr(b.lo, length(b.lo), 1) <> '0')
        THEN CAST(substr(b.lo, 2, CAST(substr(b.lo, 1, 1) AS integer)) AS bigint)
        ELSE NULL
      END
  END AS il, CASE
    WHEN b.hi IS NULL OR NOT (b.hi ~ '^[0-9]{2,}$') THEN NULL
    WHEN substr(b.hi, 1, 1) = '0' THEN
      CASE
        WHEN CAST(substr(b.hi, 2, 1) AS integer) < 9
          AND length(b.hi) >= 2 + 9 - CAST(substr(b.hi, 2, 1) AS integer)
          AND (length(b.hi) = 2 + 9 - CAST(substr(b.hi, 2, 1) AS integer) OR substr(b.hi, length(b.hi), 1) <> '0')
          AND CAST(substr(b.hi, 3, 9 - CAST(substr(b.hi, 2, 1) AS integer)) AS bigint) >= 1
          AND CAST(substr(b.hi, 3, 9 - CAST(substr(b.hi, 2, 1) AS integer)) AS bigint) <= 9 * CAST(substr('1000000000', 1, 9 - CAST(substr(b.hi, 2, 1) AS integer)) AS bigint)
        THEN CAST(substr(b.hi, 3, 9 - CAST(substr(b.hi, 2, 1) AS integer)) AS bigint) - CAST(substr('1000000000', 1, 10 - CAST(substr(b.hi, 2, 1) AS integer)) AS bigint)
        ELSE NULL
      END
    ELSE
      CASE
        WHEN length(b.hi) >= 1 + CAST(substr(b.hi, 1, 1) AS integer)
          AND (CAST(substr(b.hi, 1, 1) AS integer) = 1 OR substr(b.hi, 2, 1) <> '0')
          AND (length(b.hi) = 1 + CAST(substr(b.hi, 1, 1) AS integer) OR substr(b.hi, length(b.hi), 1) <> '0')
        THEN CAST(substr(b.hi, 2, CAST(substr(b.hi, 1, 1) AS integer)) AS bigint)
        ELSE NULL
      END
  END AS ih FROM (SELECT (SELECT MAX("n"."rank") FROM "public"."card" AS n WHERE ("n"."columnId" = (SELECT "a"."columnId" FROM "public"."card" AS a WHERE "a"."id" = $7 AND 1 = 1) OR ("n"."columnId" IS NULL AND (SELECT "a"."columnId" FROM "public"."card" AS a WHERE "a"."id" = $8 AND 1 = 1) IS NULL)) AND NOT COALESCE(("n"."id" = $9), 1 = 0) AND "n"."rank" ~ '^[0-9]{2,}$' AND 1 = 1 AND "n"."rank" <= (SELECT "a"."rank" FROM "public"."card" AS a WHERE "a"."id" = $10 AND NOT COALESCE(("a"."id" = $11), 1 = 0) AND "a"."rank" ~ '^[0-9]{2,}$' AND 1 = 1) AND NOT COALESCE(("n"."id" = $12), 1 = 0)) AS lo, (SELECT "a"."rank" FROM "public"."card" AS a WHERE "a"."id" = $13 AND NOT COALESCE(("a"."id" = $14), 1 = 0) AND "a"."rank" ~ '^[0-9]{2,}$' AND 1 = 1) AS hi OFFSET 0) AS b OFFSET 0) AS c OFFSET 0) AS d)) WHERE ("card"."id" = $15 AND "card"."rank" = (CASE WHEN (SELECT CASE WHEN length(d.k) <= 64 AND (d.lo IS NULL OR d.lo < d.k) AND (d.hi IS NULL OR d.k < d.hi) THEN d.k END FROM (SELECT c.lo, c.hi, CASE
    WHEN c.hi IS NULL THEN NULL
    WHEN (c.lo IS NOT NULL AND c.il IS NULL) OR (c.hi IS NOT NULL AND c.ih IS NULL) THEN NULL
    WHEN c.lo IS NULL AND c.hi IS NULL THEN ('10' || $16)
    WHEN c.hi IS NULL THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT CASE WHEN c.il < 0 THEN 0 ELSE c.il + 1 END AS n OFFSET 0) AS e) || $17)
    WHEN c.lo IS NULL THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT c.ih - 1 AS n OFFSET 0) AS e) || $18)
    WHEN NOT (c.lo < c.hi) THEN NULL
    WHEN c.ih - c.il >= 2 THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT c.il + 1 AS n OFFSET 0) AS e) || $19)
    WHEN substr(c.hi, 1, length(c.lo)) = c.lo THEN CASE WHEN ltrim(substr(c.hi, length(c.lo) + 1), '0') = '' THEN NULL ELSE (c.lo || substr('0000000000000000000000000000000000000000000000000000000000000000', 1, length(substr(c.hi, length(c.lo) + 1)) - length(ltrim(substr(c.hi, length(c.lo) + 1), '0')) + 1) || $20) END
    ELSE (c.lo || $21)
  END AS k FROM (SELECT b.lo, b.hi, CASE
    WHEN b.lo IS NULL OR NOT (b.lo ~ '^[0-9]{2,}$') THEN NULL
    WHEN substr(b.lo, 1, 1) = '0' THEN
      CASE
        WHEN CAST(substr(b.lo, 2, 1) AS integer) < 9
          AND length(b.lo) >= 2 + 9 - CAST(substr(b.lo, 2, 1) AS integer)
          AND (length(b.lo) = 2 + 9 - CAST(substr(b.lo, 2, 1) AS integer) OR substr(b.lo, length(b.lo), 1) <> '0')
          AND CAST(substr(b.lo, 3, 9 - CAST(substr(b.lo, 2, 1) AS integer)) AS bigint) >= 1
          AND CAST(substr(b.lo, 3, 9 - CAST(substr(b.lo, 2, 1) AS integer)) AS bigint) <= 9 * CAST(substr('1000000000', 1, 9 - CAST(substr(b.lo, 2, 1) AS integer)) AS bigint)
        THEN CAST(substr(b.lo, 3, 9 - CAST(substr(b.lo, 2, 1) AS integer)) AS bigint) - CAST(substr('1000000000', 1, 10 - CAST(substr(b.lo, 2, 1) AS integer)) AS bigint)
        ELSE NULL
      END
    ELSE
      CASE
        WHEN length(b.lo) >= 1 + CAST(substr(b.lo, 1, 1) AS integer)
          AND (CAST(substr(b.lo, 1, 1) AS integer) = 1 OR substr(b.lo, 2, 1) <> '0')
          AND (length(b.lo) = 1 + CAST(substr(b.lo, 1, 1) AS integer) OR substr(b.lo, length(b.lo), 1) <> '0')
        THEN CAST(substr(b.lo, 2, CAST(substr(b.lo, 1, 1) AS integer)) AS bigint)
        ELSE NULL
      END
  END AS il, CASE
    WHEN b.hi IS NULL OR NOT (b.hi ~ '^[0-9]{2,}$') THEN NULL
    WHEN substr(b.hi, 1, 1) = '0' THEN
      CASE
        WHEN CAST(substr(b.hi, 2, 1) AS integer) < 9
          AND length(b.hi) >= 2 + 9 - CAST(substr(b.hi, 2, 1) AS integer)
          AND (length(b.hi) = 2 + 9 - CAST(substr(b.hi, 2, 1) AS integer) OR substr(b.hi, length(b.hi), 1) <> '0')
          AND CAST(substr(b.hi, 3, 9 - CAST(substr(b.hi, 2, 1) AS integer)) AS bigint) >= 1
          AND CAST(substr(b.hi, 3, 9 - CAST(substr(b.hi, 2, 1) AS integer)) AS bigint) <= 9 * CAST(substr('1000000000', 1, 9 - CAST(substr(b.hi, 2, 1) AS integer)) AS bigint)
        THEN CAST(substr(b.hi, 3, 9 - CAST(substr(b.hi, 2, 1) AS integer)) AS bigint) - CAST(substr('1000000000', 1, 10 - CAST(substr(b.hi, 2, 1) AS integer)) AS bigint)
        ELSE NULL
      END
    ELSE
      CASE
        WHEN length(b.hi) >= 1 + CAST(substr(b.hi, 1, 1) AS integer)
          AND (CAST(substr(b.hi, 1, 1) AS integer) = 1 OR substr(b.hi, 2, 1) <> '0')
          AND (length(b.hi) = 1 + CAST(substr(b.hi, 1, 1) AS integer) OR substr(b.hi, length(b.hi), 1) <> '0')
        THEN CAST(substr(b.hi, 2, CAST(substr(b.hi, 1, 1) AS integer)) AS bigint)
        ELSE NULL
      END
  END AS ih FROM (SELECT (SELECT MAX("n"."rank") FROM "public"."card" AS n WHERE ("n"."columnId" = (SELECT "a"."columnId" FROM "public"."card" AS a WHERE "a"."id" = $22 AND 1 = 1) OR ("n"."columnId" IS NULL AND (SELECT "a"."columnId" FROM "public"."card" AS a WHERE "a"."id" = $23 AND 1 = 1) IS NULL)) AND NOT COALESCE(("n"."id" = $24), 1 = 0) AND "n"."rank" ~ '^[0-9]{2,}$' AND 1 = 1 AND "n"."rank" <= (SELECT "a"."rank" FROM "public"."card" AS a WHERE "a"."id" = $25 AND NOT COALESCE(("a"."id" = $26), 1 = 0) AND "a"."rank" ~ '^[0-9]{2,}$' AND 1 = 1) AND NOT COALESCE(("n"."id" = $27), 1 = 0)) AS lo, (SELECT "a"."rank" FROM "public"."card" AS a WHERE "a"."id" = $28 AND NOT COALESCE(("a"."id" = $29), 1 = 0) AND "a"."rank" ~ '^[0-9]{2,}$' AND 1 = 1) AS hi OFFSET 0) AS b OFFSET 0) AS c OFFSET 0) AS d) IS NOT NULL AND (("columnId" = (SELECT "a"."columnId" FROM "public"."card" AS a WHERE "a"."id" = $30 AND 1 = 1) OR ("columnId" IS NULL AND (SELECT "a"."columnId" FROM "public"."card" AS a WHERE "a"."id" = $31 AND 1 = 1) IS NULL)) AND (NOT ((SELECT MAX("n"."rank") FROM "public"."card" AS n WHERE ("n"."columnId" = (SELECT "a"."columnId" FROM "public"."card" AS a WHERE "a"."id" = $32 AND 1 = 1) OR ("n"."columnId" IS NULL AND (SELECT "a"."columnId" FROM "public"."card" AS a WHERE "a"."id" = $33 AND 1 = 1) IS NULL)) AND NOT COALESCE(("n"."id" = $34), 1 = 0) AND "n"."rank" ~ '^[0-9]{2,}$' AND 1 = 1 AND "n"."rank" <= (SELECT "a"."rank" FROM "public"."card" AS a WHERE "a"."id" = $35 AND NOT COALESCE(("a"."id" = $36), 1 = 0) AND "a"."rank" ~ '^[0-9]{2,}$' AND 1 = 1) AND NOT COALESCE(("n"."id" = $37), 1 = 0)) IS NULL OR "rank" > (SELECT MAX("n"."rank") FROM "public"."card" AS n WHERE ("n"."columnId" = (SELECT "a"."columnId" FROM "public"."card" AS a WHERE "a"."id" = $38 AND 1 = 1) OR ("n"."columnId" IS NULL AND (SELECT "a"."columnId" FROM "public"."card" AS a WHERE "a"."id" = $39 AND 1 = 1) IS NULL)) AND NOT COALESCE(("n"."id" = $40), 1 = 0) AND "n"."rank" ~ '^[0-9]{2,}$' AND 1 = 1 AND "n"."rank" <= (SELECT "a"."rank" FROM "public"."card" AS a WHERE "a"."id" = $41 AND NOT COALESCE(("a"."id" = $42), 1 = 0) AND "a"."rank" ~ '^[0-9]{2,}$' AND 1 = 1) AND NOT COALESCE(("n"."id" = $43), 1 = 0))) OR NOT ((SELECT "a"."rank" FROM "public"."card" AS a WHERE "a"."id" = $44 AND NOT COALESCE(("a"."id" = $45), 1 = 0) AND "a"."rank" ~ '^[0-9]{2,}$' AND 1 = 1) IS NULL OR "rank" < (SELECT "a"."rank" FROM "public"."card" AS a WHERE "a"."id" = $46 AND NOT COALESCE(("a"."id" = $47), 1 = 0) AND "a"."rank" ~ '^[0-9]{2,}$' AND 1 = 1)))) THEN "rank" END)) RETURNING "id" AS "id", "columnId" AS "columnId", "rank" AS "rank", "title" AS "title";
-- ["55","55","55","55","55","55","a","a","b","a","b","a","a","b","b","55","55","55","55","55","55","a","a","b","a","b","a","a","b","a","a","a","a","b","a","b","a","a","a","b","a","b","a","a","b","a","b"]
