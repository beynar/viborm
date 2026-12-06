UPDATE `card` JOIN (SELECT x.i0 AS `0viborm_i0`, x.w0 AS `0viborm_w0`, x.k AS `0viborm_k`, x.nk AS `0viborm_nk` FROM (SELECT g.i0, g.w0, g.k, CASE WHEN g.lo IS NULL AND g.hi IS NULL THEN CONCAT(CAST(length(CAST((g.slot - 1) AS CHAR)) AS CHAR), CAST((g.slot - 1) AS CHAR)) ELSE (SELECT CASE WHEN length(d.k) <= 64 AND (d.lo IS NULL OR CAST(d.lo AS BINARY) < CAST(d.k AS BINARY)) AND (d.hi IS NULL OR CAST(d.k AS BINARY) < CAST(d.hi AS BINARY)) THEN d.k END FROM (SELECT c.lo, c.hi, CASE
    WHEN FALSE THEN NULL
    WHEN (c.lo IS NOT NULL AND c.il IS NULL) OR (c.hi IS NOT NULL AND c.ih IS NULL) THEN NULL
    WHEN c.lo IS NULL AND c.hi IS NULL THEN CONCAT('10', CONCAT(LPAD(CAST(g.r AS CHAR), length(CAST(g.cnt AS CHAR)), '0'), '1'))
    WHEN c.hi IS NULL THEN CONCAT((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN CONCAT(CAST(length(CAST(e.n AS CHAR)) AS CHAR), CAST(e.n AS CHAR)) ELSE CONCAT('0', CAST(9 - length(CAST(-e.n AS CHAR)) AS CHAR), LPAD(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS CHAR)) + 1) AS SIGNED) + e.n AS CHAR), length(CAST(-e.n AS CHAR)), '0')) END FROM (SELECT CASE WHEN c.il < 0 THEN 0 ELSE c.il + 1 END AS n) AS e), CONCAT(LPAD(CAST(g.r AS CHAR), length(CAST(g.cnt AS CHAR)), '0'), '1'))
    WHEN c.lo IS NULL THEN CONCAT((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN CONCAT(CAST(length(CAST(e.n AS CHAR)) AS CHAR), CAST(e.n AS CHAR)) ELSE CONCAT('0', CAST(9 - length(CAST(-e.n AS CHAR)) AS CHAR), LPAD(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS CHAR)) + 1) AS SIGNED) + e.n AS CHAR), length(CAST(-e.n AS CHAR)), '0')) END FROM (SELECT c.ih - 1 AS n) AS e), CONCAT(LPAD(CAST(g.r AS CHAR), length(CAST(g.cnt AS CHAR)), '0'), '1'))
    WHEN NOT (CAST(c.lo AS BINARY) < CAST(c.hi AS BINARY)) THEN NULL
    WHEN c.ih - c.il >= 2 THEN CONCAT((SELECT CASE WHEN e.n IS NULL OR e.n > 999999999 OR e.n < -999999999 THEN NULL WHEN e.n >= 0 THEN CONCAT(CAST(length(CAST(e.n AS CHAR)) AS CHAR), CAST(e.n AS CHAR)) ELSE CONCAT('0', CAST(9 - length(CAST(-e.n AS CHAR)) AS CHAR), LPAD(CAST(CAST(substr('1000000000', 1, length(CAST(-e.n AS CHAR)) + 1) AS SIGNED) + e.n AS CHAR), length(CAST(-e.n AS CHAR)), '0')) END FROM (SELECT c.il + 1 AS n) AS e), CONCAT(LPAD(CAST(g.r AS CHAR), length(CAST(g.cnt AS CHAR)), '0'), '1'))
    WHEN substr(c.hi, 1, length(c.lo)) = c.lo THEN CASE WHEN TRIM(LEADING '0' FROM substr(c.hi, length(c.lo) + 1)) = '' THEN NULL ELSE CONCAT(c.lo, substr('0000000000000000000000000000000000000000000000000000000000000000', 1, length(substr(c.hi, length(c.lo) + 1)) - length(TRIM(LEADING '0' FROM substr(c.hi, length(c.lo) + 1))) + 1), CONCAT(LPAD(CAST(g.r AS CHAR), length(CAST(g.cnt AS CHAR)), '0'), '1')) END
    ELSE CONCAT(c.lo, CONCAT(LPAD(CAST(g.r AS CHAR), length(CAST(g.cnt AS CHAR)), '0'), '1'))
  END AS k FROM (SELECT b.lo, b.hi, CASE
    WHEN b.lo IS NULL OR NOT (b.lo REGEXP '^[0-9]{2,}$') THEN NULL
    WHEN substr(b.lo, 1, 1) = '0' THEN
      CASE
        WHEN CAST(substr(b.lo, 2, 1) AS SIGNED) < 9
          AND length(b.lo) >= 2 + 9 - CAST(substr(b.lo, 2, 1) AS SIGNED)
          AND (length(b.lo) = 2 + 9 - CAST(substr(b.lo, 2, 1) AS SIGNED) OR substr(b.lo, length(b.lo), 1) <> '0')
          AND CAST(substr(b.lo, 3, 9 - CAST(substr(b.lo, 2, 1) AS SIGNED)) AS SIGNED) >= 1
          AND CAST(substr(b.lo, 3, 9 - CAST(substr(b.lo, 2, 1) AS SIGNED)) AS SIGNED) <= 9 * CAST(substr('1000000000', 1, 9 - CAST(substr(b.lo, 2, 1) AS SIGNED)) AS SIGNED)
        THEN CAST(substr(b.lo, 3, 9 - CAST(substr(b.lo, 2, 1) AS SIGNED)) AS SIGNED) - CAST(substr('1000000000', 1, 10 - CAST(substr(b.lo, 2, 1) AS SIGNED)) AS SIGNED)
        ELSE NULL
      END
    ELSE
      CASE
        WHEN length(b.lo) >= 1 + CAST(substr(b.lo, 1, 1) AS SIGNED)
          AND (CAST(substr(b.lo, 1, 1) AS SIGNED) = 1 OR substr(b.lo, 2, 1) <> '0')
          AND (length(b.lo) = 1 + CAST(substr(b.lo, 1, 1) AS SIGNED) OR substr(b.lo, length(b.lo), 1) <> '0')
        THEN CAST(substr(b.lo, 2, CAST(substr(b.lo, 1, 1) AS SIGNED)) AS SIGNED)
        ELSE NULL
      END
  END AS il, CASE
    WHEN b.hi IS NULL OR NOT (b.hi REGEXP '^[0-9]{2,}$') THEN NULL
    WHEN substr(b.hi, 1, 1) = '0' THEN
      CASE
        WHEN CAST(substr(b.hi, 2, 1) AS SIGNED) < 9
          AND length(b.hi) >= 2 + 9 - CAST(substr(b.hi, 2, 1) AS SIGNED)
          AND (length(b.hi) = 2 + 9 - CAST(substr(b.hi, 2, 1) AS SIGNED) OR substr(b.hi, length(b.hi), 1) <> '0')
          AND CAST(substr(b.hi, 3, 9 - CAST(substr(b.hi, 2, 1) AS SIGNED)) AS SIGNED) >= 1
          AND CAST(substr(b.hi, 3, 9 - CAST(substr(b.hi, 2, 1) AS SIGNED)) AS SIGNED) <= 9 * CAST(substr('1000000000', 1, 9 - CAST(substr(b.hi, 2, 1) AS SIGNED)) AS SIGNED)
        THEN CAST(substr(b.hi, 3, 9 - CAST(substr(b.hi, 2, 1) AS SIGNED)) AS SIGNED) - CAST(substr('1000000000', 1, 10 - CAST(substr(b.hi, 2, 1) AS SIGNED)) AS SIGNED)
        ELSE NULL
      END
    ELSE
      CASE
        WHEN length(b.hi) >= 1 + CAST(substr(b.hi, 1, 1) AS SIGNED)
          AND (CAST(substr(b.hi, 1, 1) AS SIGNED) = 1 OR substr(b.hi, 2, 1) <> '0')
          AND (length(b.hi) = 1 + CAST(substr(b.hi, 1, 1) AS SIGNED) OR substr(b.hi, length(b.hi), 1) <> '0')
        THEN CAST(substr(b.hi, 2, CAST(substr(b.hi, 1, 1) AS SIGNED)) AS SIGNED)
        ELSE NULL
      END
  END AS ih FROM (SELECT (g.lo) AS lo, (g.hi) AS hi) AS b) AS c) AS d) END AS nk FROM (SELECT q.*, ROW_NUMBER() OVER (PARTITION BY q.w0, q.seg ORDER BY q.k, q.i0) AS r, COUNT(*) OVER (PARTITION BY q.w0, q.seg) AS cnt FROM (SELECT p.*, SUM(CASE WHEN (p.v = 0 AND p.k REGEXP '^[0-9]{2,}$') THEN 1 ELSE 0 END) OVER (PARTITION BY p.w0 ORDER BY p.k, p.i0 ROWS UNBOUNDED PRECEDING) AS seg, MAX(CASE WHEN (p.v = 0 AND p.k REGEXP '^[0-9]{2,}$') THEN p.k END) OVER (PARTITION BY p.w0 ORDER BY p.k, p.i0 ROWS UNBOUNDED PRECEDING) AS lo, MIN(CASE WHEN (p.v = 0 AND p.k REGEXP '^[0-9]{2,}$') THEN p.k END) OVER (PARTITION BY p.w0 ORDER BY p.k DESC, p.i0 DESC ROWS UNBOUNDED PRECEDING) AS hi, ROW_NUMBER() OVER (PARTITION BY p.w0, p.v ORDER BY p.k, p.i0) AS slot, ROW_NUMBER() OVER (PARTITION BY p.w0, p.v ORDER BY p.k, p.i0) AS pick FROM (SELECT `s`.`id` AS i0, `s`.`columnId` AS w0, `s`.`rank` AS k, (CASE WHEN 1 = 1 THEN 1 ELSE 0 END) AS v FROM `card` AS `s` WHERE EXISTS (SELECT 1 FROM `card` AS `w` WHERE `w`.`columnId` <=> `s`.`columnId` AND 1 = 1)) AS p) AS q WHERE q.v = 1) AS g) AS x) AS r ON `r`.`0viborm_i0` = `card`.`id` AND `r`.`0viborm_w0` <=> `card`.`columnId` AND `card`.`rank` = `r`.`0viborm_k` AND `r`.`0viborm_nk` IS NOT NULL SET `rank` = (`r`.`0viborm_nk`);
-- []
