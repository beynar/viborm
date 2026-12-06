UPDATE "public"."item" SET "rank" = ("r"."0viborm_nk") FROM (SELECT x.i0 AS "0viborm_i0", x.k AS "0viborm_k", x.nk AS "0viborm_nk" FROM (WITH g AS (SELECT q.*, ROW_NUMBER() OVER (PARTITION BY q.seg ORDER BY q.k, q.i0) AS r, COUNT(*) OVER (PARTITION BY q.seg) AS cnt FROM (SELECT p.*, SUM(CASE WHEN (p.v = 0 AND p.k ~ '^[0-9]{2,}$') THEN 1 ELSE 0 END) OVER (ORDER BY p.k, p.i0 ROWS UNBOUNDED PRECEDING) AS seg, MAX(CASE WHEN (p.v = 0 AND p.k ~ '^[0-9]{2,}$') THEN p.k END) OVER (ORDER BY p.k, p.i0 ROWS UNBOUNDED PRECEDING) AS lo, MIN(CASE WHEN (p.v = 0 AND p.k ~ '^[0-9]{2,}$') THEN p.k END) OVER (ORDER BY p.k DESC, p.i0 DESC ROWS UNBOUNDED PRECEDING) AS hi, ROW_NUMBER() OVER (PARTITION BY p.v ORDER BY p.k, p.i0) AS slot, ROW_NUMBER() OVER (PARTITION BY p.v ORDER BY p.o0 DESC, p.k, p.i0) AS pick FROM (SELECT "s"."id" AS i0, "s"."rank" AS k, "s"."id" AS o0, (CASE WHEN 1 = 1 THEN 1 ELSE 0 END) AS v FROM "public"."item" AS "s" WHERE EXISTS (SELECT 1 FROM "public"."item" AS "w" WHERE "w"."id" = $1)) AS p) AS q WHERE q.v = 1) SELECT m.i0, m.k, CASE WHEN t.lo IS NULL AND t.hi IS NULL THEN (CAST(length(CAST((t.slot - 1) AS TEXT)) AS TEXT) || CAST((t.slot - 1) AS TEXT)) ELSE (SELECT CASE WHEN length(d.k) <= 64 AND (d.lo IS NULL OR d.lo < d.k) AND (d.hi IS NULL OR d.k < d.hi) THEN d.k END FROM (SELECT c.lo, c.hi, CASE
    WHEN FALSE THEN NULL
    WHEN (c.lo IS NOT NULL AND c.il IS NULL) OR (c.hi IS NOT NULL AND c.ih IS NULL) THEN NULL
    WHEN c.lo IS NULL AND c.hi IS NULL THEN ('10' || (lpad(CAST(t.r AS TEXT), length(CAST(t.cnt AS TEXT)), '0') || '1'))
    WHEN c.hi IS NULL THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT CASE WHEN c.il < 0 THEN 0 ELSE c.il + 1 END AS n OFFSET 0) AS e) || (lpad(CAST(t.r AS TEXT), length(CAST(t.cnt AS TEXT)), '0') || '1'))
    WHEN c.lo IS NULL THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT c.ih - 1 AS n OFFSET 0) AS e) || (lpad(CAST(t.r AS TEXT), length(CAST(t.cnt AS TEXT)), '0') || '1'))
    WHEN NOT (c.lo < c.hi) THEN NULL
    WHEN c.ih - c.il >= 2 THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT c.il + 1 AS n OFFSET 0) AS e) || (lpad(CAST(t.r AS TEXT), length(CAST(t.cnt AS TEXT)), '0') || '1'))
    WHEN substr(c.hi, 1, length(c.lo)) = c.lo THEN CASE WHEN ltrim(substr(c.hi, length(c.lo) + 1), '0') = '' THEN NULL ELSE (c.lo || substr('0000000000000000000000000000000000000000000000000000000000000000', 1, length(substr(c.hi, length(c.lo) + 1)) - length(ltrim(substr(c.hi, length(c.lo) + 1), '0')) + 1) || (lpad(CAST(t.r AS TEXT), length(CAST(t.cnt AS TEXT)), '0') || '1')) END
    ELSE (c.lo || (lpad(CAST(t.r AS TEXT), length(CAST(t.cnt AS TEXT)), '0') || '1'))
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
  END AS ih FROM (SELECT (t.lo) AS lo, (t.hi) AS hi OFFSET 0) AS b OFFSET 0) AS c OFFSET 0) AS d) END AS nk FROM g AS t JOIN g AS m ON t.slot = m.pick) AS x) AS r WHERE ("r"."0viborm_i0" = "item"."id" AND "item"."rank" = "r"."0viborm_k" AND "r"."0viborm_nk" IS NOT NULL);
-- ["a"]
