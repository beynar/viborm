UPDATE "public"."card" SET "columnId" = NULL, "rank" = ((SELECT CASE WHEN length(d.k) <= 64 AND (d.lo IS NULL OR d.lo < d.k) AND (d.hi IS NULL OR d.k < d.hi) THEN d.k END FROM (SELECT c.lo, c.hi, CASE
    WHEN FALSE THEN NULL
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
  END AS ih FROM (SELECT (NULL) AS lo, (SELECT MIN("n"."rank") FROM "public"."card" AS n WHERE "n"."columnId" IS NULL AND NOT COALESCE(("n"."id" = $7), 1 = 0) AND "n"."rank" ~ '^[0-9]{2,}$' AND 1 = 1) AS hi OFFSET 0) AS b OFFSET 0) AS c OFFSET 0) AS d)) WHERE ("card"."id" = $8 AND "card"."rank" = (CASE WHEN (SELECT CASE WHEN length(d.k) <= 64 AND (d.lo IS NULL OR d.lo < d.k) AND (d.hi IS NULL OR d.k < d.hi) THEN d.k END FROM (SELECT c.lo, c.hi, CASE
    WHEN FALSE THEN NULL
    WHEN (c.lo IS NOT NULL AND c.il IS NULL) OR (c.hi IS NOT NULL AND c.ih IS NULL) THEN NULL
    WHEN c.lo IS NULL AND c.hi IS NULL THEN ('10' || $9)
    WHEN c.hi IS NULL THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT CASE WHEN c.il < 0 THEN 0 ELSE c.il + 1 END AS n OFFSET 0) AS e) || $10)
    WHEN c.lo IS NULL THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT c.ih - 1 AS n OFFSET 0) AS e) || $11)
    WHEN NOT (c.lo < c.hi) THEN NULL
    WHEN c.ih - c.il >= 2 THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT c.il + 1 AS n OFFSET 0) AS e) || $12)
    WHEN substr(c.hi, 1, length(c.lo)) = c.lo THEN CASE WHEN ltrim(substr(c.hi, length(c.lo) + 1), '0') = '' THEN NULL ELSE (c.lo || substr('0000000000000000000000000000000000000000000000000000000000000000', 1, length(substr(c.hi, length(c.lo) + 1)) - length(ltrim(substr(c.hi, length(c.lo) + 1), '0')) + 1) || $13) END
    ELSE (c.lo || $14)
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
  END AS ih FROM (SELECT (NULL) AS lo, (SELECT MIN("n"."rank") FROM "public"."card" AS n WHERE "n"."columnId" IS NULL AND NOT COALESCE(("n"."id" = $15), 1 = 0) AND "n"."rank" ~ '^[0-9]{2,}$' AND 1 = 1) AS hi OFFSET 0) AS b OFFSET 0) AS c OFFSET 0) AS d) IS NOT NULL AND (NOT COALESCE(("columnId" IS NULL), 1 = 0)) THEN "rank" END)) RETURNING "id" AS "id", "columnId" AS "columnId", "rank" AS "rank", "title" AS "title";
-- ["07","07","07","07","07","07","b","b","07","07","07","07","07","07","b"]

UPDATE "public"."card" SET "rank" = ((SELECT CASE WHEN length(d.k) <= 64 AND (d.lo IS NULL OR d.lo < d.k) AND (d.hi IS NULL OR d.k < d.hi) THEN d.k END FROM (SELECT c.lo, c.hi, CASE
    WHEN FALSE THEN NULL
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
  END AS ih FROM (SELECT (NULL) AS lo, (SELECT MIN("n"."rank") FROM "public"."card" AS n WHERE "n"."columnId" IS NULL AND NOT COALESCE(("n"."id" = $7), 1 = 0) AND "n"."rank" ~ '^[0-9]{2,}$' AND 1 = 1) AS hi OFFSET 0) AS b OFFSET 0) AS c OFFSET 0) AS d)) WHERE ("card"."id" = $8 AND "card"."rank" = (CASE WHEN (SELECT CASE WHEN length(d.k) <= 64 AND (d.lo IS NULL OR d.lo < d.k) AND (d.hi IS NULL OR d.k < d.hi) THEN d.k END FROM (SELECT c.lo, c.hi, CASE
    WHEN FALSE THEN NULL
    WHEN (c.lo IS NOT NULL AND c.il IS NULL) OR (c.hi IS NOT NULL AND c.ih IS NULL) THEN NULL
    WHEN c.lo IS NULL AND c.hi IS NULL THEN ('10' || $9)
    WHEN c.hi IS NULL THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT CASE WHEN c.il < 0 THEN 0 ELSE c.il + 1 END AS n OFFSET 0) AS e) || $10)
    WHEN c.lo IS NULL THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT c.ih - 1 AS n OFFSET 0) AS e) || $11)
    WHEN NOT (c.lo < c.hi) THEN NULL
    WHEN c.ih - c.il >= 2 THEN ((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN (CAST(length(CAST(e.n AS TEXT)) AS TEXT) || CAST(e.n AS TEXT)) ELSE ('0' || CAST(9 - length(CAST(-e.n AS TEXT)) AS TEXT) || lpad(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS TEXT)) + 1) AS bigint) + e.n AS TEXT), length(CAST(-e.n AS TEXT)), '0')) END FROM (SELECT c.il + 1 AS n OFFSET 0) AS e) || $12)
    WHEN substr(c.hi, 1, length(c.lo)) = c.lo THEN CASE WHEN ltrim(substr(c.hi, length(c.lo) + 1), '0') = '' THEN NULL ELSE (c.lo || substr('0000000000000000000000000000000000000000000000000000000000000000', 1, length(substr(c.hi, length(c.lo) + 1)) - length(ltrim(substr(c.hi, length(c.lo) + 1), '0')) + 1) || $13) END
    ELSE (c.lo || $14)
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
  END AS ih FROM (SELECT (NULL) AS lo, (SELECT MIN("n"."rank") FROM "public"."card" AS n WHERE "n"."columnId" IS NULL AND NOT COALESCE(("n"."id" = $15), 1 = 0) AND "n"."rank" ~ '^[0-9]{2,}$' AND 1 = 1) AS hi OFFSET 0) AS b OFFSET 0) AS c OFFSET 0) AS d) IS NOT NULL AND ("columnId" IS NULL AND (NOT ((NULL) IS NULL OR "rank" > (NULL)) OR NOT ((SELECT MIN("n"."rank") FROM "public"."card" AS n WHERE "n"."columnId" IS NULL AND NOT COALESCE(("n"."id" = $16), 1 = 0) AND "n"."rank" ~ '^[0-9]{2,}$' AND 1 = 1) IS NULL OR "rank" < (SELECT MIN("n"."rank") FROM "public"."card" AS n WHERE "n"."columnId" IS NULL AND NOT COALESCE(("n"."id" = $17), 1 = 0) AND "n"."rank" ~ '^[0-9]{2,}$' AND 1 = 1)))) THEN "rank" END)) RETURNING "id" AS "id", "columnId" AS "columnId", "rank" AS "rank", "title" AS "title";
-- ["07","07","07","07","07","07","b","b","07","07","07","07","07","07","b","b","b"]
