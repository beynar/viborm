# Audit systématique des issues & PRs Drizzle, Prisma et Knex (Oct–Déc 2026) — État de VibORM

**Date de l'audit :** 2026-12-07
**Base VibORM auditée :** `origin/main` (`c2032ccb9`, VibORM `1.18.0`)
**Fenêtre upstream analysée :** `2026-10-07` → `2026-12-07` (2 derniers mois)

---

## 1. Synthèse exécutive

### Couverture upstream

| Dépôt upstream | Items collectés (2 mois) | Items triés (hors bots/deps/CI) | Dossiers détaillés inspectés |
| --- | ---: | ---: | ---: |
| `drizzle-team/drizzle-orm` (incl. `drizzle-kit`) | 317 (`152` issues, `165` PRs) | 286 | 66 |
| `prisma/prisma` | 789 (`136` issues, `653` PRs) | 651 | 89 |
| `prisma/prisma-engines` | 15 (`3` issues, `12` PRs) | 12 | 5 |
| `knex/knex` | 47 (`11` issues, `36` PRs) | 44 | 19 |
| **Total** | **1 168** | **993** | **179 (118 cas distincts)** |

### Bilan sur VibORM

| Catégorie | Nombre | Commentaire |
| --- | ---: | --- |
| **🔴 Vulnérable (confirmé)** | **17** | `9` P1, `7` P2, `1` P3 — bugs reproductibles confirmés ligne par ligne dans VibORM |
| **🟠 Partiellement vulnérable / écart de parité** | **20** | `1` P1, `11` P2, `8` P3 — chemin principal protégé mais bord/dialecte/driver encore exposé |
| **🟢 Déjà protégé (non vulnérable)** | **73** | Vérifiés dans le code (Raptor 3, `TransactionBoundDriver`, `SavepointQueue`, `inlineLiterals`, `Sql.projectWalk`, etc.) |
| **⚪ Non applicable** | **8** | MSSQL, Oracle, MongoDB, driver `mariadb`, héritage mono-table Prisma 8, `node-sqlite3` |

> **Constats majeurs :** L'architecture de VibORM protège déjà contre la grande majorité des bugs graves observés chez Drizzle, Prisma et Knex ces deux derniers mois (16/23 sur les transactions/drivers, 18/24 sur le query engine, 18/29 sur les migrations, 8/9 sur les injections SQL cœur). En revanche, **10 failles P1** (principalement migrations DDL/introspection, `TIMETZ`, `pg.PoolClient` mort en transaction, `distinct` + `include`, writes imbriqués sur drivers batch `holds: false`, et `sideEffects` bundler) ainsi que **18 P2** et **9 P3** méritent des correctifs ciblés.

---

## 2. Tableau maître de priorisation (37 constats actionnables)

| ID | Statut | Prio | Domaine | Upstream | Résumé du problème | Position VibORM | Fixer ? |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **F-01** | 🔴 | **P1** | Migrations | Drizzle [#6649](https://github.com/drizzle-team/drizzle-orm/issues/6649), [#6676](https://github.com/drizzle-team/drizzle-orm/issues/6676) | FK enfant émise avant le nouvel `UNIQUE`/index/colonne parent sur table existante (PG `42830`, MySQL `1822`) | [utils.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/utils.ts#L314-L377) | **Oui** |
| **F-02** | 🔴 | **P1** | Migrations | Drizzle [#6509](https://github.com/drizzle-team/drizzle-orm/issues/6509), [#6800](https://github.com/drizzle-team/drizzle-orm/pull/6800) | Collisions de noms et ordre erroné sur renames (tables, colonnes, index/contraintes dérivés) | [utils.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/utils.ts#L193-L285), [base.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/base.ts#L825-L901) | **Oui** |
| **F-03** | 🔴 | **P1** | Migrations | Drizzle [#6747](https://github.com/drizzle-team/drizzle-orm/issues/6747) | MySQL 8 : ajout/remplacement/suppression d'une PK `AUTO_INCREMENT` en 2 `ALTER TABLE` → errno `1075` | [mysql/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/mysql/index.ts#L1083-L1086) | **Oui** |
| **F-04** | 🔴 | **P1** | Migrations | Drizzle [#6754](https://github.com/drizzle-team/drizzle-orm/issues/6754) | PG : `ALTER COLUMN TYPE` sur une colonne utilisée par une colonne générée échoue (`0A000`) | [postgres/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/index.ts#L1337-L1352) | **Oui** |
| **F-05** | 🔴 | **P1** | Migrations | Drizzle [#6737](https://github.com/drizzle-team/drizzle-orm/issues/6737), [#6756](https://github.com/drizzle-team/drizzle-orm/issues/6756) | Introspection PG ne filtre pas les index de contraintes `EXCLUDE` (`contype = 'x'`) → `push` planifie `DROP INDEX` (`2BP01`) | [postgres/introspect.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/introspect.ts#L154-L155) | **Oui** |
| **F-06** | 🔴 | **P1** | Drivers / Tx | Drizzle [#6701](https://github.com/drizzle-team/drizzle-orm/issues/6701) | `pg.PoolClient` mort en transaction garde son slot de pool jusqu'à la fin du callback (épuisement `pool.max`) | [pg/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/pg/index.ts#L138-L150), [pg/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/pg/index.ts#L733-L785) | **Oui** |
| **F-07** | 🔴 | **P1** | Query Engine | Prisma [#31172](https://github.com/prisma/orm/issues/31172), [#31177](https://github.com/prisma/orm/pull/31177) | `distinct` + `include` évalue les sous-requêtes `include` pour **toutes** les lignes candidates avant déduplication | [sql-queries.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/shared/sql-queries.ts#L3931-L3935), [select-assembly.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/adapters/shared/select-assembly.ts#L137-L163) | **Oui** |
| **F-08** | 🟠 | **P1** | Query Engine | Prisma [#31119](https://github.com/prisma/orm/pull/31119) | Sur drivers batch (`holds: false` : D1, DO, Neon HTTP), un write imbriqué invalidant le `where` parent fait échouer l'`UPDATE` avec commit partiel | [store.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/write/store.ts#L1858-L1881), [statements.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/write/statements.ts#L156-L166) | **Oui** |
| **F-09** | 🔴 | **P1** | Types / Codecs | Prisma [#30551](https://github.com/prisma/orm/pull/30551) | PG `TIMETZ` : offset UTC supprimé sans conversion à la lecture et omis (`+00`) à l'écriture | [query.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/shared/query.ts#L4011-L4029), [sql-queries.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/shared/sql-queries.ts#L1363-L1366) | **Oui** |
| **F-10** | 🔴 | **P1** | Packaging | Drizzle [#6715](https://github.com/drizzle-team/drizzle-orm/issues/6715) | `package.json#sideEffects` omet `./dist/migrations/surrealdb.mjs` et `./dist/migrations/snowflake.mjs` (strip par bundlers) | [package.json](file:///Users/arnaud/.t3/worktrees/viborm/rbac/package.json#L291-L300) | **Oui** |
| **F-11** | 🔴 | **P2** | Sécurité | Prisma [#31141](https://github.com/prisma/orm/issues/31141), [#31148](https://github.com/prisma/orm/pull/31148), [#31173](https://github.com/prisma/orm/pull/31173) | Clés `Object.prototype` / `__proto__` : corruption de valeurs d'enum supprimées, noms de clés composées non validés, crash Studio `EXPLAIN` | [enum-removals.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/push/enum-removals.ts#L56-L61), [model.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/schema/model/model.ts#L364-L384), [explain.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/packages/studio/src/explain.ts#L214-L332) | **Oui** |
| **F-12** | 🔴 | **P2** | Migrations | Drizzle [#6738](https://github.com/drizzle-team/drizzle-orm/issues/6738) | Introspection PG confond `nextval()` sur séquence non possédée avec `SERIAL` et supprime le défaut au `push` | [postgres/introspect.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/introspect.ts#L525-L537), [catalog-digest.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/catalog-digest.ts#L164) | **Oui** |
| **F-13** | 🔴 | **P2** | Query Engine | Prisma [#30793](https://github.com/prisma/orm/issues/30793), [#30796](https://github.com/prisma/orm/pull/30796) | SQLite `json_object` / `json_array` non découpés en chunks → dépassement `SQLITE_MAX_FUNCTION_ARG` (100 sur D1/SQLite) | [sqlite-adapter.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/adapters/databases/sqlite/sqlite-adapter.ts#L586-L595) | **Oui** |
| **F-14** | 🔴 | **P2** | Drivers | Prisma [#31066](https://github.com/prisma/orm/pull/31066) | `DATABASE_URL` avec host vide (`mysql://user@/db`, `mysql:///db`, `postgres://user@/db` + overrides/`sslrootcert=system`) | [mysql-utils.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/shared/mysql-utils.ts#L14-L85), [pg/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/pg/index.ts#L185-L205), [driver-options.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/shared/driver-options.ts#L132-L143) | **Oui** |
| **F-15** | 🔴 | **P2** | Types / Codecs | Drizzle [#6730](https://github.com/drizzle-team/drizzle-orm/issues/6730) | Parseurs de tableaux PG décodent `{NUL\L}` / `{\NULL}` en SQL `NULL` et cassent les échappements non quotés `{a\,b}` | [array-literal.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/adapters/databases/postgres/array-literal.ts#L12-L46), [query.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/shared/query.ts#L4049-L4076) | **Oui** |
| **F-16** | 🔴 | **P2** | Erreurs | Prisma [#31335](https://github.com/prisma/orm/issues/31335) | MySQL errnos `1263` (`ER_WARN_NULL_TO_NOTNULL`) et `1364` non mappés en `NotNullConstraintError` + `meta.columns` absent | [error-mapping.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/error-mapping.ts#L234-L243), [driver-error-context.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/driver-error-context.ts#L428-L441) | **Oui** |
| **F-17** | 🔴 | **P2** | Client / Tx | Prisma [#31238](https://github.com/prisma/orm/issues/31238) | `$transaction([...])` n'attache jamais `statementIndex` sur l'erreur de l'opération en échec | [array-transaction.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/client/array-transaction.ts#L276-L312) | **Oui** |
| **F-18** | 🔴 | **P3** | Packaging | Drizzle [#6695](https://github.com/drizzle-team/drizzle-orm/issues/6695) | `./package.json` non exporté dans `package.json#exports` | [package.json](file:///Users/arnaud/.t3/worktrees/viborm/rbac/package.json#L16-L277) | **Oui** |
| **F-19** | 🟠 | **P2** | Sécurité / DDL | Knex [#6572](https://github.com/knex/knex/pull/6572), [#6598](https://github.com/knex/knex/pull/6598) | MySQL `NO_BACKSLASH_ESCAPES` non refusé au preflight → corruption de valeurs littérales (`\`, `\n`) + drift post-commit | [pinned-session.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/mysql/pinned-session.ts#L170-L220), [string-literal.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/adapters/databases/mysql/string-literal.ts#L25-L48) | **Oui** |
| **F-20** | 🟠 | **P2** | Drivers / Tx | Knex [#6547](https://github.com/knex/knex/issues/6547), [#6549](https://github.com/knex/knex/pull/6549), Drizzle [#6572](https://github.com/drizzle-team/drizzle-orm/issues/6572), [#6574](https://github.com/drizzle-team/drizzle-orm/pull/6574) | `PgDriver.transaction()` ignore `result.command === "ROLLBACK"` sur `COMMIT` (protégé via `withTransaction`, non vérifié au niveau driver) | [pg/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/pg/index.ts#L741-L762) | **Oui** |
| **F-21** | 🟠 | **P2** | Migrations | Drizzle [#6590](https://github.com/drizzle-team/drizzle-orm/issues/6590) | PG `DEFAULT ARRAY[]::varchar[]` tronqué en `ARRAY[]` invalide et jamais normalisé égal à `'{}'` | [postgres/introspect.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/introspect.ts#L613), [push-fingerprint.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/push-fingerprint.ts#L464-L479) | **Oui** |
| **F-22** | 🟠 | **P2** | Migrations | Drizzle [#6756](https://github.com/drizzle-team/drizzle-orm/issues/6756), Prisma [#31289](https://github.com/prisma/orm/issues/31289), [#31298](https://github.com/prisma/orm/pull/31298) | PG `UNIQUE (...) INCLUDE (...)` / `PK (...) INCLUDE (...)` (contraintes) contournent le contrôle `indnkeyatts <> indnatts` | [postgres/introspect.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/introspect.ts#L146-L149), [postgres/runtime.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/runtime.ts#L100) | **Oui** |
| **F-23** | 🟠 | **P2** | Migrations | Prisma [#30658](https://github.com/prisma/orm/issues/30658) | `apply()` concurrent sur base PG vierge libère `pg_try_advisory_xact_lock` au commit bootstrap → `MIGRATION_MARKER_CONFLICT` | [apply-v1.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/apply-v1.ts#L370-L373), [pinned-session.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/pinned-session.ts#L938-L945) | **Oui** |
| **F-24** | 🟠 | **P2** | Query Engine | Prisma [#30873](https://github.com/prisma/orm/issues/30873), [#31163](https://github.com/prisma/orm/pull/31163) | Chunking `createMany` (`bsd()`) suppose 1 bind/champ et sous-découpe les champs multi-binds (`point`, `Sql`) | [statements.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/write/statements.ts#L468-L485) | **Oui** |
| **F-25** | 🟠 | **P2** | Query Engine | Knex [#6575](https://github.com/knex/knex/pull/6575) | `returned.push(...read)` dans `Verbs.#many` → `RangeError` stack overflow sur >125k lignes retournées | [verbs.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/write/verbs.ts#L1094-L1099) | **Oui** |
| **F-26** | 🟠 | **P2** | Types / Codecs | Prisma [#30804](https://github.com/prisma/orm/issues/30804), [#30809](https://github.com/prisma/orm/pull/30809) | Cross-realm (Jest/vm) : `v.json()` rejette les objets plats, `mysql2` raw rate `Uint8Array`, `extensions/key`/`codec`/`permissions` utilisent `instanceof` | [json.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/validation/primitives/json.ts#L93-L94), [mysql2/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/mysql2/index.ts#L92-L98), [key.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/extensions/key.ts#L172-L176) | **Oui** |
| **F-27** | 🟠 | **P2** | Drivers | Drizzle [#6741](https://github.com/drizzle-team/drizzle-orm/issues/6741) | `LibSQLDriver` raw SQL (`$queryRaw`/`$queryRawUnsafe`) retourne `bigint` pour des entiers normaux (`normalizeSQLiteRawRows` absent) | [libsql/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/libsql/index.ts#L189-L233) | **Oui** |
| **F-28** | 🟠 | **P2** | Erreurs | Prisma [#31379](https://github.com/prisma/orm/issues/31379) | Regex MySQL `for key '([^']+)'` non ancrée en fin de chaîne (forgeable par valeur utilisateur) + errno `1586` manquant | [driver-error-context.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/driver-error-context.ts#L94), [error-mapping.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/error-mapping.ts#L220-L221) | **Oui** |
| **F-29** | 🟠 | **P2** | Erreurs | Prisma [#31230](https://github.com/prisma/orm/pull/31230) | SQLite/LibSQL `SQLITE_CONSTRAINT_PRIMARYKEY` / `"PRIMARY KEY constraint failed"` (tables `.withoutRowid()`) non mappé en `UniqueConstraintError` | [error-mapping.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/error-mapping.ts#L215-L224) | **Oui** |
| **F-30** | 🟠 | **P3** | Erreurs | Prisma [#31215](https://github.com/prisma/orm/issues/31215), [#31227](https://github.com/prisma/orm/pull/31227) | `CHECK` constraint : MariaDB `4025` manquant, `meta.constraint` non extrait sur MySQL/SQLite, fallback message SQLite non scopé au dialecte | [error-mapping.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/error-mapping.ts#L244-L252), [error-mapping.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/error-mapping.ts#L670-L679) | **Oui** |
| **F-31** | 🟠 | **P3** | Sécurité / PII | Drizzle [#6471](https://github.com/drizzle-team/drizzle-orm/issues/6471), [#6476](https://github.com/drizzle-team/drizzle-orm/pull/6476) | Drivers Snowflake et SurrealDB copient le message brut provider dans `VibORMError.message` (contournant `includeProviderDetails: false`) | [snowflake/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/snowflake/index.ts#L273-L299), [surrealdb/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/surrealdb/index.ts#L222-L240) | **Oui** |
| **F-32** | 🟠 | **P3** | Erreurs | Drizzle [#6723](https://github.com/drizzle-team/drizzle-orm/issues/6723) | `libsql` rejette `\0` avec un simple `TypeError` transformé en `QueryError(V2001)` opaque au lieu de `INVALID_INPUT` (`V4002`) | [libsql/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/libsql/index.ts#L70-L77) | **Oui** |
| **F-33** | 🟠 | **P3** | Introspection | Drizzle [#6490](https://github.com/drizzle-team/drizzle-orm/pull/6490), [#6491](https://github.com/drizzle-team/drizzle-orm/issues/6491), [#6494](https://github.com/drizzle-team/drizzle-orm/issues/6494) | Regex `QUOTED = /^'([\s\S]*)'$/` dans `pull` capture `'a'::text \|\| 'b'` comme un littéral texte | [introspect/columns.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/introspect/columns.ts#L86), [introspect/columns.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/introspect/columns.ts#L276-L283) | **Oui** |
| **F-34** | 🟠 | **P3** | Types / Codecs | Drizzle [#6552](https://github.com/drizzle-team/drizzle-orm/issues/6552), [#6559](https://github.com/drizzle-team/drizzle-orm/pull/6559), Prisma [#30412](https://github.com/prisma/orm/pull/30412) | `postgres.js` raw SQL envoie `+010000-...` pour les `Date` >= an 10000 (PG `22009`) | [postgres/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/postgres/index.ts#L130-L131) | **Oui (raw)** |
| **F-35** | 🟠 | **P3** | Types / Codecs | Prisma [#31158](https://github.com/prisma/orm/issues/31158), [#31159](https://github.com/prisma/orm/pull/31159) | `postgres.js` raw SQL envoie `-000001-...` pour les dates BC (`>= 2 BC`) au lieu de la syntaxe PG `... BC` | [postgres/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/postgres/index.ts#L130-L131) | **Oui (raw)** |
| **F-36** | 🟠 | **P3** | Types / Codecs | Drizzle [#6496](https://github.com/drizzle-team/drizzle-orm/issues/6496), [#6629](https://github.com/drizzle-team/drizzle-orm/pull/6629) | Serveur PG avec `DateStyle` non-ISO (`SQL, DMY`, `German`) → refus bruyant `V2006` (pas de corruption silencieuse, mais lecture bloquée) | [datetime-physical-codec.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/validation/primitives/datetime-physical-codec.ts#L118) | **Documenter / optionnel** |
| **F-37** | 🟠 | **P3** | Drivers / Pool | Prisma [#31229](https://github.com/prisma/orm/pull/31229) | Connexions PG idle dans le pool non sondées avant réutilisation (coupure NAT/scale-to-zero silencieuse) | [pg/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/pg/index.ts#L458-L493) | **Opt-in / documenter** |

---

## 3. Détail des 17 vulnérabilités confirmées (🔴)

### Priorité P1 — Critiques (à corriger en priorité)

#### F-01 — FK enfant émise avant le nouvel `UNIQUE`/index/colonne parent sur table existante (PG & MySQL)
- **Upstream :** Drizzle [#6649](https://github.com/drizzle-team/drizzle-orm/issues/6649), Drizzle [#6676](https://github.com/drizzle-team/drizzle-orm/issues/6676)
- **Erreur :** Lorsqu'une même migration/push ajoute une colonne, une contrainte `UNIQUE`, un index unique ou une PK sur une table parent **existante** ET crée une nouvelle table enfant avec une FK référençant cette nouvelle clé, `CREATE TABLE child` (priorité `8`) et sa FK sont émis **avant** `addColumn` (`10`), `addPrimaryKey` (`13`), `addUniqueConstraint` (`14`) et `createIndex` (`15`). PostgreSQL échoue avec `42830` (`there is no unique constraint matching given keys`) / `42703`, MySQL avec `1822` (`ER_FK_NO_INDEX_PARENT`).
- **Position dans VibORM :**
  - [src/migrations/utils.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/utils.ts#L49-L57) (`OPERATION_PRIORITY`)
  - [src/migrations/utils.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/utils.ts#L314-L377) (`extractForwardReferenceForeignKeys`) : `createdTablePosition.get(fk.referencedTable)` vaut `undefined` quand la table parent existait déjà, donc `isForwardReference` est `false` et la FK reste attachée au `createTable`.
  - [src/migrations/drivers/postgres/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/index.ts#L1106-L1113) et [src/migrations/drivers/mysql/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/mysql/index.ts#L1020-L1022).
- **Faut-il fixer ?** **Oui (P1)** — casse tout ajout combiné de clé unique sur parent + table enfant en une migration.
- **Idée de fix :** Dans `extractForwardReferenceForeignKeys`, extraire aussi en `addForeignKey` (priorité `16`) toute FK dont `fk.referencedTable` reçoit un `addColumn`, `alterColumn`, `renameColumn`, `addPrimaryKey`, `addUniqueConstraint`, `createIndex` ou `renameTable` dans le même lot d'opérations (en vérifiant la compatibilité avec `createsTablesOnly` dans [push-v1.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/push-v1.ts#L334-L346)).
- **Test de régression :** Push & generate PG + MySQL : partir de `Parent(id PK, tenantId)`, ajouter `UNIQUE(tenantId, id)` sur `Parent` + créer `Child` avec FK composite vers `Parent(tenantId, id)` en un seul diff.

---

#### F-02 — Collisions de noms et ordre erroné lors des `renameTable` / `renameColumn` / renames dérivés
- **Upstream :** Drizzle [#6509](https://github.com/drizzle-team/drizzle-orm/issues/6509), Drizzle [#6800](https://github.com/drizzle-team/drizzle-orm/pull/6800)
- **Erreur :** Plusieurs bugs d'ordonnancement font qu'un rename prend un nom encore détenu à ce stade de la migration (PG `42P07 relation already exists`, MySQL `1061 Duplicate key name`) :
  1. `operationTargetsColumn` retourne `true` pour **tous** les `dropIndex`/`dropUniqueConstraint`/`dropForeignKey` non-raw sur `tableName`, forçant `renameColumn` (et ses renames d'index dérivés) **avant** un `dropIndex` qui libérait précisément le nom cible.
  2. `supersededIndexDrops` diffère `dropIndex` à priorité `15.5` sans vérifier si `derivedRenamesOf` réclame ce nom à priorité `9`/`11` (y compris inter-tables sur PG).
  3. `operationTargetsTable(dropTable(B), B)` et `operationTargetsColumn(dropColumn(T, b), T, b)` forcent `rename(A -> B)` **avant** `drop(B)` ; `createTable(A)` (priorité `8`) passe **avant** `renameTable(A -> B)` (`9`) ; un rename en chaîne `A -> B` + `B -> C` peut exécuter `A -> B` en premier.
  4. `derivedRenamesOf` émet les renames dans l'ordre d'itération de `Map` sans tri topologique ni détection de cycle.
- **Position dans VibORM :**
  - [src/migrations/utils.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/utils.ts#L93-L134) (`supersededIndexDrops`)
  - [src/migrations/utils.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/utils.ts#L193-L285) (`sortOperations`, `operationTargetsTable`, `operationTargetsColumn`)
  - [src/migrations/drivers/base.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/base.ts#L825-L901) (`derivedRenamesOf`, `compileDerivedRenamesOf`)
- **Faut-il fixer ?** **Oui (P1)** — produit du SQL qui échoue en production sur des refactorings de schéma pourtant légitimes.
- **Idée de fix :** Inverser les dépendances de libération de noms (`rename(A -> B)` dépend de `drop(B)` et précède `create(A)` ; `rename(B -> C)` précède `rename(A -> B)`). Ne faire dépendre un `dropIndex`/`dropUniqueConstraint`/`dropForeignKey` de `renameColumn` que s'il vise le nom *post-rename*, et exclure de `supersededIndexDrops` tout nom pris par un rename dérivé. Trier topologiquement `derivedRenamesOf` (et refuser les cycles avec `MigrationError`).
- **Test de régression :** Tests unitaires sur `sortOperations` + tests live PG/MySQL couvrant : rename `a -> b` + drop `items_b_idx` ; `dropTable(B) + renameTable(A -> B)` ; `createTable(A) + renameTable(A -> B)` ; chaîne `B -> C` + `A -> B`.

---

#### F-03 — MySQL 8 : ajout, remplacement ou suppression d'une PK `AUTO_INCREMENT` en 2 `ALTER TABLE` (`ER_WRONG_AUTO_KEY` 1075)
- **Upstream :** Drizzle [#6747](https://github.com/drizzle-team/drizzle-orm/issues/6747)
- **Erreur :** Sur MySQL 8, ajouter une nouvelle colonne PK `AUTO_INCREMENT` à une table existante émet `ALTER TABLE t ADD COLUMN id INT AUTO_INCREMENT NOT NULL` (priorité `10`) séparément de `ALTER TABLE t ADD PRIMARY KEY (id)` (priorité `13`). Symétriquement, supprimer/remplacer une PK `AUTO_INCREMENT` émet `ALTER TABLE t DROP PRIMARY KEY` (priorité `5`) avant `DROP COLUMN` (`6`) ou `MODIFY COLUMN` (`12`). MySQL rejette les deux avec l'errno `1075` (`there can be only one auto column and it must be defined as a key`).
- **Position dans VibORM :**
  - [src/migrations/utils.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/utils.ts#L46-L54)
  - [src/migrations/drivers/mysql/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/mysql/index.ts#L915-L921), [L1083-L1086](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/mysql/index.ts#L1083-L1086), [L1478-L1495](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/mysql/index.ts#L1478-L1495)
- **Faut-il fixer ?** **Oui (P1)** — rend impossible tout remplacement/ajout de PK `AUTO_INCREMENT` sur MySQL 8.
- **Idée de fix :** Dans `MySQLMigrationDriver`, coalescer dans un unique `ALTER TABLE` :
  - `generateAddColumn` + `addPrimaryKey` suivant (quand `op.column.autoIncrement` et `primaryKey.columns[0] === op.column.name`) → `ALTER TABLE t ADD COLUMN ... AUTO_INCREMENT ..., ADD PRIMARY KEY (...)` (et `generateAddPrimaryKey` retourne `[]` si déjà fusionné).
  - `generateDropPrimaryKey` quand la PK courante est `autoIncrement` → soit retirer `AUTO_INCREMENT` via `MODIFY COLUMN` avant `DROP PRIMARY KEY`, soit fusionner `DROP PRIMARY KEY, DROP COLUMN ...` si la colonne est supprimée.
- **Test de régression :** Test MySQL 8 reproduisant `#6747` (remplacement d'une PK existante référencée par une PK `AUTO_INCREMENT`, et l'inverse).

---

#### F-04 — PostgreSQL : changer le type d'une colonne référencée par une colonne générée échoue (`0A000`)
- **Upstream :** Drizzle [#6754](https://github.com/drizzle-team/drizzle-orm/issues/6754)
- **Erreur :** Modifier le type d'une colonne `c` (ex. `integer` → `bigint`) référencée par une colonne générée `g` inchangée émet un simple `ALTER TABLE "t" ALTER COLUMN "c" TYPE bigint USING "c"::bigint`. PostgreSQL refuse avec `0A000: cannot alter type of a column used by a generated column`. De plus, sur `push`, l'introspection PG ne stocke que le marqueur `{ stored, hash }` sans `expression` et `planner.ts` n'a pas de `withDeclaredGeneratedExpressions` pour réhydrater l'expression d'une colonne générée inchangée.
- **Position dans VibORM :**
  - [src/migrations/drivers/postgres/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/index.ts#L1337-L1352) (`generateAlterColumn`)
  - [src/migrations/drivers/postgres/introspect.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/introspect.ts#L897-L915)
  - [src/migrations/push/planner.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/push/planner.ts#L245-L251)
- **Faut-il fixer ?** **Oui (P1)** — nous venons tout juste d'expédier `.generated()` dans VibORM `1.18.0` (#232) !
- **Idée de fix :**
  1. Ajouter `withDeclaredGeneratedExpressions(current, desired)` dans `src/migrations/push/planner.ts` (calqué sur `withDeclaredRawTemplates`, appairé par `(table, column, hash)`).
  2. Dans `PostgresMigrationDriver.generateAlterColumn`, quand `from.type !== to.type`, identifier les colonnes générées survivantes de la table (qui ne sont pas déjà drop/recréées dans le diff), les `DROP COLUMN` avant `ALTER COLUMN TYPE`, puis les recréer (`ADD COLUMN ... GENERATED ALWAYS AS (...) STORED`, commentaire marqueur + index/uniques survivants).
- **Test de régression :** Test PG live (`push` + `generate`/`apply`) : table `t(id, c int, g int generated("c * 2"))` avec index sur `g`, passage de `c` à `bigint`, vérification des valeurs recalculées et de la survie de l'index.

---

#### F-05 — Introspection PG n'exclut pas les index de contraintes `EXCLUDE` (`pg_constraint.contype = 'x'`)
- **Upstream :** Drizzle [#6737](https://github.com/drizzle-team/drizzle-orm/issues/6737), Drizzle [#6756](https://github.com/drizzle-team/drizzle-orm/issues/6756)
- **Erreur :** La requête `indexesSource` ne filtre que `c.contype IN ('u', 'p')`. L'index sous-jacent d'une contrainte `EXCLUDE USING gist (...)` ou `EXCLUDE USING btree (...)` (`contype = 'x'`) est donc introspecté comme un index ordinaire. `push` planifie un `DROP INDEX` qui échoue avec PG `2BP01` (`cannot drop index ... because constraint ... requires it`), et `pull` l'émet comme un simple index en perdant la contrainte.
- **Position dans VibORM :**
  - [src/migrations/drivers/postgres/introspect.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/introspect.ts#L154-L155) (`indexesSource`, réutilisé par `DECISION_SNAPSHOT_QUERY` et `catalog-digest.ts`)
  - [src/migrations/drivers/postgres/runtime.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/runtime.ts#L100) (`ADOPTION_HAZARDS_QUERY` ne signale pas `contype = 'x'`)
- **Faut-il fixer ?** **Oui (P1)** — correctif de 2 lignes à très fort impact pour toute base PG avec `EXCLUDE` (réservations, plages temporelles).
- **Idée de fix :** Passer `c.contype IN ('u','p')` à `c.contype IN ('u','p','x')` dans `introspect.ts#L155`, et ajouter la détection `k.contype = 'x'` dans `ADOPTION_HAZARDS_QUERY` (`runtime.ts#L100,L252-L263`) pour avertir proprement sur `pull` / `adopt`.
- **Test de régression :** Test PG avec `EXCLUDE USING gist (r WITH &&)` : vérifier que `push` renvoie `noop` (jamais `DROP INDEX`) et que `pull`/`adopt` signalent la contrainte `EXCLUDE` comme hazard sans émettre de faux index.

---

#### F-06 — `pg.PoolClient` mort en transaction retient son slot de pool jusqu'à la fin du callback
- **Upstream :** Drizzle [#6701](https://github.com/drizzle-team/drizzle-orm/issues/6701)
- **Erreur :** Lorsqu'une connexion PostgreSQL est coupée pendant qu'un callback `$transaction` attend une promesse non-DB (`idle_in_transaction_session_timeout`, `pg_terminate_backend`, failover, PgBouncer), `holdClientErrors` capture l'événement `'error'` (évitant un crash `uncaughtException`), mais `PgDriver.transaction()` ne consulte `clientErrors.f()` qu'**après** le retour de `fn(poolClient)`. Sans `timeout` explicite, le `PoolClient` mort reste immobilisé contre `pool.max` jusqu'à ce que le callback se résolve (ou indéfiniment), provoquant un épuisement du pool.
- **Position dans VibORM :**
  - [src/drivers/pg/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/pg/index.ts#L138-L150) (`holdClientErrors`)
  - [src/drivers/pg/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/pg/index.ts#L733-L785) (`PgDriver.transaction`)
  - [src/drivers/driver.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/driver.ts#L565-L572) (`TransactionBoundDriver.runTransactionBody`)
- **Faut-il fixer ?** **Oui (P1)** — cause directe de blocage de pool en production sur failover PG / timeouts idle-in-tx.
- **Idée de fix :** Faire exposer par `holdClientErrors(client)` une promesse `lost: Promise<never>` rejetant dès `'error'` (et nettoyer dans `s()`). Dans `PgDriver.transaction()`, faire la course entre `fn(poolClient)` et `clientErrors.lost` (en attachant un `.catch(() => {})` sur le rejet tardif de `fn`) et déclencher `closeTransactionScope(failure)` sur le `TransactionBoundDriver`, afin que `close()` exécute immédiatement `poolClient.release(discard)`.
- **Test de régression :** `PgDriver` sur un pool `max: 1` : démarrer une transaction dont le callback attend une promesse pendante, émettre `'error'` sur le `PoolClient` (ou `idle_in_transaction_session_timeout = 100`), vérifier le rejet immédiat avec `ConnectionError`, l'appel à `release(err)`, et la disponibilité immédiate du pool pour la requête suivante.

---

#### F-07 — `distinct` + `include` évalue les sous-requêtes `include` sur toutes les lignes candidates avant déduplication
- **Upstream :** Prisma [#31172](https://github.com/prisma/orm/issues/31172), Prisma [#31177](https://github.com/prisma/orm/pull/31177)
- **Erreur :** Dès que `distinct` est présent, `canWrap` est forcé à `false` (`!page.d` à la racine et `!window.d` en imbriqué). Les sous-requêtes corrélées / `LATERAL` des `include` restent donc dans la liste `SELECT` **avant** `DISTINCT ON` (PG sans `orderBy`/`LIMIT`) et **à l'intérieur** de la sous-requête `ROW_NUMBER() OVER (...)` avant `WHERE _rn = 1` et `LIMIT`/`OFFSET` (PG avec `orderBy`, et 100 % des `distinct` sur MySQL/SQLite/Snowflake). Sur 100 000 lignes candidates réduites à 100 lignes distinctes, les `include` s'exécutent 1 000× trop de fois.
- **Position dans VibORM :**
  - [src/query-engine/raptor3/shared/sql-queries.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/shared/sql-queries.ts#L3931-L3935) (`canWrap` racine : `!page.d`)
  - [src/query-engine/raptor3/shared/sql-queries.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/shared/sql-queries.ts#L4745-L4749) (`canWrap` relation imbriquée : `!window.d`)
  - [src/adapters/shared/select-assembly.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/adapters/shared/select-assembly.ts#L137-L163) (`assembleDistinctOnEmulation`)
- **Faut-il fixer ?** **Oui (P1)** — explosion de latence/CPU en production sur toute requête `distinct` avec `include`.
- **Idée de fix :** Autoriser `wrapBase` / `wrapChild` lorsque `distinct` est actif et que la projection comporte des sous-requêtes/laterals de relation : placer `DISTINCT ON` ou `ROW_NUMBER()` + `WHERE _rn = 1` + `LIMIT`/`OFFSET` dans la table dérivée interne (en ne projetant que `baseCols` + clés d'ordre), et n'évaluer les `include` que dans le `SELECT` externe sur les lignes conservées.
- **Test de régression :** Test de forme SQL + exécution PG/MySQL/SQLite sur `findMany({ distinct: ["postId"], orderBy: [...], include: { author: true } })` (avec et sans `take`, et en `include` imbriqué) vérifiant que la sous-requête `author` est bien à l'extérieur de `DISTINCT ON` / `_distinct_subquery`.

---

> *Note : **F-08 (P1)** est classé en vulnérabilité partielle (🟠, uniquement sur les drivers batch `holds: false`) et détaillé en tête de la Section 4.*

#### F-09 — PostgreSQL `TIMETZ` : offset UTC supprimé sans conversion à la lecture et omis (`+00`) à l'écriture
- **Upstream :** Prisma [#30551](https://github.com/prisma/orm/pull/30551)
- **Erreur :** VibORM supporte explicitement `s.time(t => t.pg.TIMETZ())`. À la lecture, `decodeTime` fait `value.replace(TIME_ZONE_SUFFIX, "")`, supprimant silencieusement l'offset (`10:30:00+05:30` devient `10:30:00` au lieu de `05:00:00`), et `TIME_TEXT` rejette les offsets avec secondes (`±HH:MM:SS`). À l'écriture, `sql-queries.ts` envoie une heure nue `"HH:mm:ss.sss"` sans `+00`, ce qui fait que PostgreSQL l'interprète dans le `TimeZone` de la session au lieu d'UTC.
- **Position dans VibORM :**
  - Lecture : [src/query-engine/raptor3/shared/query.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/shared/query.ts#L3916-L3918), [L4011-L4029](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/shared/query.ts#L4011-L4029) (`decodeTime`)
  - Écriture : [src/query-engine/raptor3/shared/sql-queries.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/shared/sql-queries.ts#L1363-L1366) + [src/validation/primitives/iso.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/validation/primitives/iso.ts#L224-L245)
- **Faut-il fixer ?** **Oui (P1)** — corruption silencieuse de données dès que le `TimeZone` de session PG n'est pas `UTC` ou qu'un autre client écrit un offset non nul.
- **Idée de fix :**
  - Dans `decodeTime`, accepter `±HH[:MM[:SS]]` et convertir en heure UTC modulo 24h en préservant les millisecondes (sans modifier les valeurs sans offset des colonnes `TIME`).
  - Dans l'adaptateur PG / `sql-queries.ts`, suffixer `+00` à l'écriture uniquement lorsque le type natif de la colonne est `timetz` / `time with time zone` (en laissant `TIME` nu).
- **Test de régression :** Sur PG/PGlite avec `SET TIME ZONE 'Asia/Tokyo'`, écrire `"10:30:00.123"` en `TIMETZ`, vérifier `col::text = '10:30:00.123+00'`, et relire `'10:30:00+05:30'` (`"05:00:00"`) et `'01:00:00+05:30'` (`"19:30:00"`, wrap minuit).

---

#### F-10 — `package.json#sideEffects` omet `./dist/migrations/surrealdb.mjs` et `./dist/migrations/snowflake.mjs`
- **Upstream :** Drizzle [#6715](https://github.com/drizzle-team/drizzle-orm/issues/6715)
- **Erreur :** Les deux fichiers `src/migrations/dialects/surrealql.ts` et `src/migrations/dialects/snowflake.ts` exécutent un appel `registerMigrationDriver(...)` au niveau module, mais leurs sorties compilées sont absentes du tableau `"sideEffects"` de `package.json`. Tout bundler (`esbuild`, `bun build`, `webpack`, `rolldown`) peut éliminer l'enregistrement par tree-shaking, causant une erreur au runtime (`migration driver not registered`).
- **Position dans VibORM :**
  - [package.json](file:///Users/arnaud/.t3/worktrees/viborm/rbac/package.json#L291-L300)
  - [src/migrations/dialects/surrealql.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/dialects/surrealql.ts#L9) & [src/migrations/dialects/snowflake.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/dialects/snowflake.ts#L11)
- **Faut-il fixer ?** **Oui (P1)** — 2 lignes à ajouter + test contractuel pour garantir que tout futur dialecte de migration soit couvert.
- **Idée de fix :** Ajouter `"./dist/migrations/surrealdb.mjs"` et `"./dist/migrations/snowflake.mjs"` dans `package.json#sideEffects`, et ajouter une assertion dans les tests de contrat package qui vérifie que chaque entrée `src/migrations/dialects/*.ts` figure dans `sideEffects`.
- **Test de régression :** Test esbuild `--bundle` sur `import "viborm/migrations/surrealdb"` et `import "viborm/migrations/snowflake"` vérifiant que `registerMigrationDriver` est conservé dans le bundle.

---

### Priorité P2 — Importantes

#### F-11 — Clés `Object.prototype` / `__proto__` dans les suppressions d'enums, clés composées et Studio `EXPLAIN`
- **Upstream :** Prisma [#31141](https://github.com/prisma/orm/issues/31141), [#31148](https://github.com/prisma/orm/pull/31148), [#31173](https://github.com/prisma/orm/pull/31173)
- **Erreur :** Si les noms de modèles/tables/colonnes/champs cœur sont déjà protégés par `isValidSchemaIdentifier`, **trois surfaces** restent vulnérables :
  1. **Migrations d'enums :** `value in op.valueReplacements` retourne `true` pour une valeur d'enum nommée `toString`/`constructor`/`valueOf`, sautant le consentement et mettant à jour les lignes en base avec `'function toString() { [native code] }'` ; `mappings["__proto__"] = ...` mute le prototype et perd le mapping.
  2. **Clés composées `.id(fields, { name })` / `.unique(fields, { name })` :** `withCompound` ne valide pas `options.name` via `isValidSchemaIdentifier`, et `v.object` `readInput` lit `input[key]` sans `Object.hasOwn` et écrit `output[key] = ...` sur `{}`.
  3. **Studio `EXPLAIN` :** `postgresCatalog`/`mysqlCatalog`/`sqliteCatalog`/`aliasesOf`/`schemasOf` groupent les noms de tables réelles dans des `{}` plats (`[...(indexes[table] ?? []), ...]`) — une table nommée `constructor` ou `toString` lève `TypeError: ... is not iterable`, et `__proto__` disparaît.
- **Position dans VibORM :**
  - [src/migrations/push/enum-removals.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/push/enum-removals.ts#L56-L61), [L276-L282](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/push/enum-removals.ts#L276-L282)
  - [src/migrations/drivers/sql.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/sql.ts#L107-L122), [src/migrations/types.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/types.ts#L795-L799), [src/migrations/resolver.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/resolver.ts#L672-L679)
  - [src/schema/model/model.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/schema/model/model.ts#L364-L384), [src/validation/primitives/object.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/validation/primitives/object.ts#L557-L566)
  - [packages/studio/src/explain.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/packages/studio/src/explain.ts#L214-L332), [packages/studio/src/plan-catalog.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/packages/studio/src/plan-catalog.ts#L52-L67)
- **Faut-il fixer ?** **Oui (P2)** — corruption silencieuse de données dans les migrations d'enums + crash Studio.
- **Idée de fix :** Utiliser `Object.hasOwn` + `Object.create(null)`/`Object.defineProperty` (via `emptyRecord`/`put` de `src/schema/record.ts`) dans les maps de remplacement d'enums et le catalogue `EXPLAIN` de Studio ; valider `options.name` dans `withCompound` avec `isValidSchemaIdentifier` ; garder `Object.hasOwn` dans `v.object` `readInput`.
- **Test de régression :** Tests unitaires supprimant `["toString", "constructor", "__proto__"]` d'un enum ; refus de `.unique(["a", "b"], { name: "__proto__" })` ; test Studio `explain` sur tables nommées `constructor`/`toString`/`__proto__`.

---

#### F-12 — Introspection PG confond `nextval()` sur une séquence non possédée avec `SERIAL`
- **Upstream :** Drizzle [#6738](https://github.com/drizzle-team/drizzle-orm/issues/6738)
- **Erreur :** Toute colonne `int2`/`int4`/`int8` ayant `DEFAULT nextval('shared_seq'::regclass)` sur une séquence partagée (non possédée par la colonne, aucun `pg_depend` `deptype = 'a'`) est classée `autoIncrement: true` sans `default`. Au `push` contre un `s.int()` ordinaire, VibORM émet `DROP DEFAULT` et détruit le lien vers la séquence partagée ; au `pull`, il l'émet comme `increment` (séquence privée).
- **Position dans VibORM :**
  - [src/migrations/drivers/postgres/introspect.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/introspect.ts#L144), [L525-L537](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/introspect.ts#L525-L537), [L604](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/introspect.ts#L604)
  - [src/migrations/drivers/postgres/catalog-digest.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/catalog-digest.ts#L164)
- **Faut-il fixer ?** **Oui (P2)** — destruction silencieuse de défauts sur séquences partagées PG.
- **Idée de fix :** Ajouter un booléen `has_owned_sequence` dans `COLUMNS_SOURCE` (`EXISTS (... pg_depend sd ... sd.deptype = 'a')`) et conditionner la branche `nextval(...)` de `isAutoIncrement` et `AUTO_INCREMENT_SQL` à `has_owned_sequence = true` (tout en conservant `identity_kind IN ('a', 'd')` inchangé).
- **Test de régression :** Créer `CREATE SEQUENCE shared_seq` + colonne `DEFAULT nextval('shared_seq'::regclass)` : vérifier `autoIncrement === false` et conservation de `default`.

---

#### F-13 — SQLite `json_object` et `json_array` non découpés (`SQLITE_MAX_FUNCTION_ARG`)
- **Upstream :** Prisma [#30793](https://github.com/prisma/orm/issues/30793), Prisma [#30796](https://github.com/prisma/orm/pull/30796)
- **Erreur :** Contrairement à PostgreSQL (déjà chunké à 100 args / 50 paires dans [postgres-adapter.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/adapters/databases/postgres/postgres-adapter.ts#L133-L175)), `sqliteJsonObject` et `sqliteJsonArray` passent tous les arguments dans un seul appel SQL. Sur SQLite/D1 (`SQLITE_MAX_FUNCTION_ARG = 100`), un `include` sur un modèle > 100 colonnes (`json_array`) ou un carrier > 50 clés (`json_object`) échoue avec `too many arguments on function json_array/json_object`.
- **Position dans VibORM :**
  - [src/adapters/databases/sqlite/sqlite-adapter.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/adapters/databases/sqlite/sqlite-adapter.ts#L586-L595)
- **Faut-il fixer ?** **Oui (P2)** — casse les modèles larges sur D1 et SQLite.
- **Idée de fix :** Respecter la limite de 100 arguments :
  - `sqliteJsonObject` : `json_object(...)` pour `<= 50` paires, puis chaîner `json_set(acc, '$."clé"', val, ...)` par tranches de `<= 49` paires (99 args max).
  - `sqliteJsonArray` : `json_array(...)` pour `<= 100` éléments, puis chaîner `json_insert(acc, '$[#]', v1, ...)` par tranches de `<= 49` éléments (99 args max).
- **Test de régression :** Test unitaire SQL (51/130 paires, 101/250 éléments) + test SQLite live d'un `include` sur un modèle à 130 colonnes.

---

#### F-14 — `DATABASE_URL` avec host vide (`mysql://user@/db`, `mysql:///db`, `postgres://user@/db` + overrides/`sslrootcert=system`)
- **Upstream :** Prisma [#31066](https://github.com/prisma/orm/pull/31066)
- **Erreur :** WHATWG `new URL()` rejette les DSN standard à host vide avec userinfo (`mysql://user@/db`, `postgres://user@/db`) et produit `hostname: ""` sur `mysql:///db`. En conséquence :
  1. `parseMySQLUrl` échoue sur `mysql://user@/db` et injecte `host: ""` sur `mysql:///db?socketPath=...`.
  2. `PgDriver` échoue dès qu'une option override (`password`, `ssl`, `database`, …) est combinée à `postgres://user@/db`.
  3. `systemRootAsVerifyFull` ignore silencieusement `?sslrootcert=system` sur `postgres://user@/db?sslrootcert=system`.
- **Position dans VibORM :**
  - [src/drivers/shared/mysql-utils.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/shared/mysql-utils.ts#L14-L85)
  - [src/drivers/pg/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/pg/index.ts#L185-L205)
  - [src/drivers/shared/driver-options.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/shared/driver-options.ts#L132-L143)
- **Faut-il fixer ?** **Oui (P2)** — casse les connexions Unix socket et défauts libpq/MySQL.
- **Idée de fix :** Introduire un helper partagé de parsing d'URL tolérant un host vide derrière `@` (substitution temporaire d'un sentinel si `new URL` échoue sur `^[a-z][a-z0-9+.-]*://[^/?#]*@(/|\?|$)`), omettre `host` dans `parseMySQLUrl` quand `hostname === ""`, et réutiliser ce helper dans `pg/index.ts` et `systemRootAsVerifyFull`.
- **Test de régression :** Tests unitaires pour `mysql://user@/db`, `mysql:///db?socketPath=...`, `postgres://user@/db` + overrides, et `postgres://user@/db?sslrootcert=system`.

---

#### F-15 — Parseurs de tableaux PostgreSQL : échappement de `NULL` (`{NUL\L}` / `{\NULL}`) et virgules échappées `{a\,b}`
- **Upstream :** Drizzle [#6730](https://github.com/drizzle-team/drizzle-orm/issues/6730)
- **Erreur :** En PostgreSQL, `{NUL\L}` ou `{\NULL}` représente la chaîne littérale `"NULL"` (pas SQL `NULL`). Or :
  1. `readArrayLiteralText` déséchappe `\` sans tracer de drapeau `escaped`, puis compare `!quoted && value === "NULL"` → renvoie `null` à tort (et un `\` final avant `}` avale `}`).
  2. `providerArrayMembers` (runtime Raptor 3 pour tableaux d'enums et tableaux temporels PG) ne gère **aucun** `\` sur les éléments non quotés (`body.indexOf(",")`), renvoyant `"NUL\\L"` ou découpant `{a\,b}` en deux éléments.
- **Position dans VibORM :**
  - [src/adapters/databases/postgres/array-literal.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/adapters/databases/postgres/array-literal.ts#L12-L46)
  - [src/query-engine/raptor3/shared/query.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/shared/query.ts#L4049-L4076)
- **Faut-il fixer ?** **Oui (P2)** — corruption de données sur des littéraux PG valides ; correctif trivial et partagé.
- **Idée de fix :** Ajouter `let escaped = false` et le contrôle de borne de fin dans `readArrayLiteralText` (`!quoted && !escaped && value.toUpperCase() === "NULL"`), et réutiliser `readArrayLiteralText` dans `providerArrayMembers` pour n'avoir qu'un seul parseur faisant autorité.
- **Test de régression :** Tester les deux parseurs sur `{NUL\L,"NULL",NULL,a\,b,null}` → `["NULL", "NULL", null, "a,b", null]` et rejeter `{abc\}`.

---

#### F-16 — MySQL errnos `1263` (`ER_WARN_NULL_TO_NOTNULL`) et `1364` non mappés en `NotNullConstraintError` + `meta.columns` absent
- **Upstream :** Prisma [#31335](https://github.com/prisma/orm/issues/31335)
- **Erreur :** Seul l'errno MySQL `1048` (`ER_BAD_NULL_ERROR`) est mappé en `NotNullConstraintError` (`V3003` / `P2011`). Les errnos `1263` (insertion multi-lignes / `INSERT ... SELECT` avec `NULL`) et `1364` (`ER_NO_DEFAULT_FOR_FIELD`) tombent dans un `QueryError` générique (`V2001`). De plus, `mysql2` ne renseignant pas `err.column`, `meta.columns` est toujours `undefined` pour `1048`, `1263` et `1364`.
- **Position dans VibORM :**
  - [src/drivers/error-mapping.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/error-mapping.ts#L234-L243)
  - [src/drivers/driver-error-context.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/driver-error-context.ts#L428-L441)
- **Faut-il fixer ?** **Oui (P2)** — cohérence cross-dialectes de `NotNullConstraintError` et `meta.columns`.
- **Idée de fix :** Ajouter `1263`/`ER_WARN_NULL_TO_NOTNULL` et `1364`/`ER_NO_DEFAULT_FOR_FIELD` dans `PROVIDER_FAILURES`, et extraire la colonne depuis le message MySQL dans `driver-error-context.ts` (`Column '([^']+)' cannot be null`, `NULL supplied to NOT NULL column '([^']+)' at row \d+`, `Field '([^']+)' doesn't have a default value`).
- **Test de régression :** Tests unitaires `normalizeDriverError` sur payloads MySQL `1048`, `1263` et `1364` vérifiant `NotNullConstraintError`, `prismaCode === "P2011"` et `meta.columns`.

---

#### F-17 — `$transaction([...])` n'attache jamais l'index de l'opération en échec (`meta.statementIndex`)
- **Upstream :** Prisma [#31238](https://github.com/prisma/orm/issues/31238)
- **Erreur :** Bien que `meta.statementIndex` existe dans `driver-error-context.ts` et soit renseigné dans `DriverTransactionBase.executeBatch`, `$transaction([op0, op1, op2])` passe par `sendTransaction` sur tous les drivers transactionnels (`pg`, `postgres`, `pglite`, `bun-sql`, `mysql2`, `planetscale`, `sqlite3`, `bun-sqlite`, `libsql`, `durable-object`) et n'attache jamais `index` à l'erreur rejetée.
- **Position dans VibORM :**
  - [src/client/array-transaction.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/client/array-transaction.ts#L276-L312) (`sendTransaction`)
- **Faut-il fixer ?** **Oui (P2)** — information gratuite déjà connue dans la boucle `for`, très utile en production pour diagnostiquer une erreur dans un batch transactionnel.
- **Idée de fix :** Dans `sendTransaction`, entourer l'exécution de chaque élément (chemin direct et chemin `slot`) et enrichir toute `VibORMError` via `attachMissingMeta(failure, { statementIndex: index })`.
- **Test de régression :** Exécuter `client.$transaction([op0, failingOp1, op2])` (sans et avec extension active) sur `sqlite3`/`pglite` et vérifier `err.meta.statementIndex === 1`.

---

### Priorité P3 — Qualité / DX

#### F-18 — `./package.json` absent de `package.json#exports`
- **Upstream :** Drizzle [#6695](https://github.com/drizzle-team/drizzle-orm/issues/6695)
- **Erreur :** `import("viborm/package.json")` / `require("viborm/package.json")` échoue avec `ERR_PACKAGE_PATH_NOT_EXPORTED`, bloquant les plugins/outils qui lisent la version installée.
- **Position dans VibORM :** [package.json](file:///Users/arnaud/.t3/worktrees/viborm/rbac/package.json#L16-L277)
- **Faut-il fixer ?** **Oui (P3)** — 1 ligne, coût nul en bundle.
- **Idée de fix :** Ajouter `"./package.json": "./package.json"` dans `package.json#exports` et le couvrir dans `tests/package/exports-smoke.mjs`.

---

## 4. Détail des 20 vulnérabilités partielles / écarts de parité (🟠)

#### F-08 (P1) — Write imbriqué cassant le filtre `where` parent sur drivers batch non bloquants (`holds: false` : D1, Durable Object, Neon HTTP)
- **Upstream :** Prisma [#31119](https://github.com/prisma/orm/pull/31119)
- **Déjà protégé :** Tous les drivers transactionnels (`holds: true` : `pg`, `postgres`, `pglite`, `mysql2`, `sqlite3`, `bun-sqlite`, `libsql`) mettent `again: false` et ciblent l'`UPDATE` par clé primaire uniquement.
- **Lacune :** Sur D1, Durable Object et Neon HTTP (`holds: false`), `under()` ([src/query-engine/raptor3/write/store.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/write/store.ts#L1858-L1881)) met `again: true` dès que la ligne parent elle-même n'a pas encore été modifiée, sans vérifier si une écriture précédente dans le même lot a touché un modèle lu par `found.facts.reads`. Ainsi, sur un `update` auto-référentiel (`where: { id: 41, reports: { every: { id: { lt: 100 } } } }` + `manager: { create: { id: 200, manager: { connect: { id: 41 } } } }`), l'`UPDATE` ré-applique le filtre désormais faux ([statements.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/write/statements.ts#L156-L166)), touche 0 ligne (laissant `200` commité !) et échoue avec `TransactionError: update row count changed.`.
- **Idée de fix :** Dans `Store.#steps`, forcer `again: false` si une entrée d'écriture antérieure dans `log[sentFrom..place)` touche un modèle présent dans `selector.facts.reads` (la prémisse initiale `ask(...)` a déjà validé le filtre avant les écritures).

#### F-19 (P2) — MySQL `NO_BACKSLASH_ESCAPES` non refusé au preflight
- **Upstream :** Knex [#6572](https://github.com/knex/knex/pull/6572), Knex [#6598](https://github.com/knex/knex/pull/6598)
- **Déjà protégé :** Pas de SQLi possible car [mysql/string-literal.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/adapters/databases/mysql/string-literal.ts#L25-L48) double les apostrophes (`''`), jamais `\'`.
- **Lacune :** `mysqlStringLiteral` échappe `\`, `\n`, `\r`, `\0`, `\u001a` par antislash, mais `proveMySQLExactValueSession` ([src/migrations/drivers/mysql/pinned-session.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/mysql/pinned-session.ts#L170-L220)) ne refuse pas `NO_BACKSLASH_ESCAPES` → corruption des valeurs littérales stockées + `MIGRATION_DRIFT` post-commit.
- **Idée de fix :** Refuser `NO_BACKSLASH_ESCAPES` dans `proveMySQLExactValueSession` avec `MigrationError(..., DRIVER_NOT_SUPPORTED)` avant toute DDL.

#### F-20 (P2) — `PgDriver.transaction()` n'inspecte pas `result.command === "ROLLBACK"` sur `COMMIT`
- **Upstream :** Knex [#6547](https://github.com/knex/knex/issues/6547), [#6549](https://github.com/knex/knex/pull/6549), Drizzle [#6572](https://github.com/drizzle-team/drizzle-orm/issues/6572), [#6574](https://github.com/drizzle-team/drizzle-orm/pull/6574)
- **Déjà protégé :** Le chemin public `client.$transaction` (`TransactionBoundDriver`) marque `tx._t.rb` à la moindre erreur de requête et refuse d'envoyer `COMMIT` (`assertTransactionCommittable`).
- **Lacune :** Au niveau driver, [src/drivers/pg/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/pg/index.ts#L741-L762) ignore la valeur de retour de `poolClient.query("COMMIT")`. Un appel direct à `pgDriver._transaction` (ou un abort côté serveur/proxy hors `scopedTx`) résout comme commité alors que PG a répondu `command: "ROLLBACK"`.
- **Idée de fix :** Vérifier `result?.command === "ROLLBACK"` (ou `!== "COMMIT"`) dans `commit` de `PgDriver.transaction()` et lever `TransactionError`.

#### F-21 (P2) — PG `DEFAULT ARRAY[]::varchar[]` tronqué en `ARRAY[]` invalide
- **Upstream :** Drizzle [#6590](https://github.com/drizzle-team/drizzle-orm/issues/6590)
- **Déjà protégé :** `pull` échoue de façon sûre en skippant le défaut plutôt que d'émettre du code cassé.
- **Lacune :** `cleanDefault` ([src/migrations/drivers/postgres/introspect.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/introspect.ts#L613)) retire `::character varying[]` → laisse `ARRAY[]` (SQL PG invalide `42P18`), et [push-fingerprint.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/push-fingerprint.ts#L464-L479) ne reconnaît pas `ARRAY[]` comme équivalent à `'{}'` (drift permanent contre `s.string().array().default([])`).
- **Idée de fix :** Normaliser `/^ARRAY\[\]$/i` (après retrait du cast sur colonne tableau) en `"'{}'"` dans `cleanDefault` et `catalog-digest.ts`, et ne jamais retirer le cast des `ARRAY[...]` non vides.

#### F-22 (P2) — PG contraintes `UNIQUE (...) INCLUDE (...)` / `PRIMARY KEY (...) INCLUDE (...)`
- **Upstream :** Drizzle [#6756](https://github.com/drizzle-team/drizzle-orm/issues/6756), Prisma [#31289](https://github.com/prisma/orm/issues/31289), [#31298](https://github.com/prisma/orm/pull/31298)
- **Déjà protégé :** Les index autonomes (`indexesSource`) détectent `indnkeyatts <> indnatts`, `DESC`/`NULLS FIRST`, expressions et opclasses non par défaut ; `keyConstraintSource` ne lit que `conkey` (n'affaiblit jamais la clé unique).
- **Lacune :** `keyConstraintSource` ([src/migrations/drivers/postgres/introspect.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/introspect.ts#L146-L149)) et `ADOPTION_HAZARDS_QUERY` ([src/migrations/drivers/postgres/runtime.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/drivers/postgres/runtime.ts#L100)) ne vérifient pas `pg_index.indnkeyatts <> pg_index.indnatts` sur `k.conindid` → les colonnes `INCLUDE` d'une contrainte `UNIQUE`/`PK` sont silencieusement ignorées sans avertissement.
- **Idée de fix :** Joindre `pg_catalog.pg_index ix ON ix.indexrelid = k.conindid` dans `ADOPTION_HAZARDS_QUERY` (et/ou `keyConstraintSource`) pour signaler les contraintes avec colonnes `INCLUDE`.

#### F-23 (P2) — `apply()` concurrent sur base PG vierge libère le verrou au commit bootstrap
- **Upstream :** Prisma [#30658](https://github.com/prisma/orm/issues/30658)
- **Déjà protégé :** Aucun rejeu DDL (`type ... already exists`) n'est possible grâce à `assertLockedSinceDecision`.
- **Lacune :** [src/migrations/apply-v1.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/apply-v1.ts#L370-L373) appelle inconditionnellement `commitLockedTransaction` après `ensureControlTables` pour PlanetScale Neki. Sur PostgreSQL standard, ce commit libère `pg_try_advisory_xact_lock` en milieu de commande : 2 réplicas démarrant simultanément sur une base vierge peuvent faire échouer le premier avec `MIGRATION_MARKER_CONFLICT` au lieu d'un `noop` propre.
- **Idée de fix :** Ne déclencher `commitLockedTransaction` dans `apply-v1.ts#L372` que lorsque `command.commitsSchemaChangesAlone()` est `true` (Neki), gardant bootstrap et application dans la même transaction verrouillée sur PG standard.

#### F-24 (P2) — Chunking `createMany` (`bsd()`) sous-estime les colonnes multi-binds (`point`, `Sql`)
- **Upstream :** Prisma [#30873](https://github.com/prisma/orm/issues/30873), [#31163](https://github.com/prisma/orm/pull/31163)
- **Déjà protégé :** Tous les drivers déclarent `maxBindParametersPerStatement`, dédupliquent via `NumberedSql`, et refusent proprement tout dépassement avant I/O (`UnsupportedOperationError`).
- **Lacune :** [src/query-engine/raptor3/write/statements.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/write/statements.ts#L468-L485) estime le nombre de binds à `(count + 1) * fields`, alors que `point` émet 2 binds (PG/MySQL) ou 4 binds (SQLite) et une valeur `Sql` arbitraire `value.values.length` binds → `createMany` de 55 lignes `point` sur D1 (`bound = 100`) échoue au lieu de chunker en 2 `INSERT`.
- **Idée de fix :** Compter les binds réels par colonne/valeur dans `bsd()` (ou passer par `compileBindBudgetChunks` de [src/query-engine/bind-budget.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/bind-budget.ts#L23-L74)).

#### F-25 (P2) — `returned.push(...read)` stack overflow sur très grands `createMany`/`updateMany` avec `select`
- **Upstream :** Knex [#6575](https://github.com/knex/knex/pull/6575)
- **Déjà protégé :** `Sql.projectWalk` ([src/sql/sql.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/sql/sql.ts#L95-L123)) utilise une boucle `for` sans spread.
- **Lacune :** [src/query-engine/raptor3/write/verbs.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/query-engine/raptor3/write/verbs.ts#L1094-L1099) fait `returned.push(...read)`. Sur PG où `= ANY($1)` n'utilise qu'1 bind pour > 125 000 lignes, `read` dépasse la limite d'arguments de pile V8 (`RangeError: Maximum call stack size exceeded`).
- **Idée de fix :** Remplacer `returned.push(...read)` par une simple boucle `for (let i = 0; i < read.length; i++) returned.push(read[i]!);`.

#### F-26 (P2) — Valeurs cross-realm (`node:vm`, Jest, Workers) dans `v.json()`, `mysql2` raw et extensions
- **Upstream :** Prisma [#30804](https://github.com/prisma/orm/issues/30804), [#30809](https://github.com/prisma/orm/pull/30809)
- **Déjà protégé :** L1 `validateDate`/`validateIso*`/`validateBlob` et `snapshotProviderParameters` utilisent déjà `isDate`/`isUint8Array` basés sur internal slots ([value-guards.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/validation/value-guards.ts#L27-L53)).
- **Lacune :**
  - `v.json()` ([src/validation/primitives/json.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/validation/primitives/json.ts#L93-L94)) exige `prototype === Object.prototype`, rejetant tout objet `{ a: 1 }` créé dans un contexte VM Jest.
  - `mysql2` raw ([src/drivers/mysql2/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/mysql2/index.ts#L92-L98)) teste `v instanceof Uint8Array`.
  - [src/extensions/key.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/extensions/key.ts#L172-L176), [src/extensions/codec.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/extensions/codec.ts#L128-L130) et [src/permissions/compile.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/permissions/compile.ts#L530) utilisent encore `instanceof Date` / `Uint8Array` / `ArrayBuffer`.
- **Idée de fix :** Accepter les objets plats cross-realm (`Object.getPrototypeOf(prototype) === null`) dans `json.ts` (comme déjà fait dans [provider-parameter-snapshot.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/provider-parameter-snapshot.ts#L161-L166)) et utiliser `isDate`/`isUint8Array` dans les 4 autres sites.

#### F-27 (P2) — `LibSQLDriver` raw SQL retourne `bigint` pour des entiers normaux (`COUNT(*)`, `id`)
- **Upstream :** Drizzle [#6741](https://github.com/drizzle-team/drizzle-orm/issues/6741)
- **Déjà protégé :** `SQLite3Driver` et `BunSQLiteDriver` appellent `normalizeSQLiteRawRows(rows)` sur toutes les requêtes raw.
- **Lacune :** [src/drivers/libsql/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/libsql/index.ts#L189-L233) active `intMode: "bigint"` mais retourne `result.rows` directement dans `execute` (quand `context?.model === "$raw"`) et `executeRaw` sans appeler `normalizeSQLiteRawRows` → casse `JSON.stringify` sur `$queryRaw`.
- **Idée de fix :** Appliquer `normalizeSQLiteRawRows` dans `LibSQLDriver.execute` (quand `context?.model === "$raw"`) et `LibSQLDriver.executeRaw`.

#### F-28 (P2) — Regex MySQL duplicate-key non ancrée (forgeable par valeur utilisateur) + errno `1586` absent
- **Upstream :** Prisma [#31379](https://github.com/prisma/orm/issues/31379)
- **Déjà protégé :** MySQL `1062` extrait bien `table` et `constraint` dans le cas nominal.
- **Lacune :** `MYSQL_KEY_IN_MESSAGE_PATTERN = /for key '([^']+)'/` ([src/drivers/driver-error-context.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/driver-error-context.ts#L94)) n'est pas ancré en fin de ligne : une valeur dupliquée contenant `' for key 'evil.fake` forge `meta.table` et `meta.constraint`. De plus, l'errno `1586` (`ER_DUP_ENTRY_WITH_KEY_NAME`) est absent de [error-mapping.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/error-mapping.ts#L220-L221).
- **Idée de fix :** Ancrer la regex à la fin (`/for key '([^']+)'$/`, avec `lastIndexOf(".")` pour séparer table et contrainte) et ajouter `1586`/`ER_DUP_ENTRY_WITH_KEY_NAME`.

#### F-29 (P2) — SQLite / LibSQL `SQLITE_CONSTRAINT_PRIMARYKEY` non mappé en `UniqueConstraintError`
- **Upstream :** Prisma [#31230](https://github.com/prisma/orm/pull/31230)
- **Déjà protégé :** `UNIQUE`, `NOT NULL`, `FOREIGN KEY` et `CHECK` sont bien mappés même sur LibSQL distant sans `rawCode`.
- **Lacune :** `SQLITE_CONSTRAINT_PRIMARYKEY` (`1555`) et `"PRIMARY KEY constraint failed"` (émis notamment par les tables `.withoutRowid()`, que VibORM supporte) manquent dans [src/drivers/error-mapping.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/error-mapping.ts#L215-L224) et tombent en `QueryError(V2001)`.
- **Idée de fix :** Ajouter `"SQLITE_CONSTRAINT_PRIMARYKEY"` et `"PRIMARY KEY constraint failed"` à la règle `UniqueConstraintError` (`P2002`).

#### F-30 (P3) — `CHECK` constraint : MariaDB `4025`, `meta.constraint` MySQL/SQLite, et fallback SQLite non scopé
- **Upstream :** Prisma [#31215](https://github.com/prisma/orm/issues/31215), [#31227](https://github.com/prisma/orm/pull/31227)
- **Déjà protégé :** PG `23514`, MySQL `3819` et SQLite `SQLITE_CONSTRAINT_CHECK` mappent déjà vers `CheckConstraintError` (`V3004` / `P2004`).
- **Lacune :** MariaDB `4025` (`ER_CONSTRAINT_FAILED`) manque ; `meta.constraint` n'est pas extrait pour MySQL `3819` / MariaDB `4025` / SQLite `CHECK constraint failed: ...` ; `findSQLiteMessageFailure` ([error-mapping.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/error-mapping.ts#L670-L679)) ne vérifie pas `context.dialect === "sqlite"` ni `code !== "SQLITE_ERROR"`.
- **Idée de fix :** Ajouter `4025`, extraire le nom de contrainte dans `driver-error-context.ts`, et limiter `findSQLiteMessageFailure` au dialecte `sqlite` hors `SQLITE_ERROR`.

#### F-31 (P3) — Snowflake et SurrealDB copient le message provider brut dans `VibORMError.message`
- **Upstream :** Drizzle [#6471](https://github.com/drizzle-team/drizzle-orm/issues/6471), [#6476](https://github.com/drizzle-team/drizzle-orm/pull/6476)
- **Déjà protégé :** Jamais de dump de `params` dans `.message`, et PG/MySQL/SQLite rédigent `cause.message` quand `includeProviderDetails: false`.
- **Lacune :** [src/drivers/snowflake/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/snowflake/index.ts#L273-L299) et [src/drivers/surrealdb/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/surrealdb/index.ts#L222-L240) interpolent `error.message` brut (qui peut contenir la valeur PII fautive) dans `VibORMError.message`.
- **Idée de fix :** Utiliser des messages génériques par catégorie (alignés sur `error-mapping.ts`) et laisser le détail brut uniquement dans `cause`.

#### F-32 (P3) — `libsql` rejette `\0` avec un `TypeError` nu (converti en `V2001` générique)
- **Upstream :** Drizzle [#6723](https://github.com/drizzle-team/drizzle-orm/issues/6723)
- **Déjà protégé :** Les 5 drivers PG renvoient SQLSTATE `22021` préservé dans `meta.providerSqlState`.
- **Lacune :** [src/drivers/libsql/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/libsql/index.ts#L70-L77) lève un `TypeError` nu qui est ensuite masqué en `QueryError(V2001)` sans code.
- **Idée de fix :** Lever `new QueryError(..., { code: VibORMErrorCode.INVALID_INPUT, meta: { driver: "libsql" } })`.

#### F-33 (P3) — `pull` : regex `QUOTED = /^'([\s\S]*)'$/` trop permissive sur expressions par défaut
- **Upstream :** Drizzle [#6490](https://github.com/drizzle-team/drizzle-orm/pull/6490), [#6491](https://github.com/drizzle-team/drizzle-orm/issues/6491), [#6494](https://github.com/drizzle-team/drizzle-orm/issues/6494)
- **Déjà protégé :** Émission JSON (zéro injection template TS), double-déséchappement MySQL et préservation des backslashes SQLite sont corrects.
- **Lacune :** [src/migrations/introspect/columns.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/introspect/columns.ts#L86), [L276-L283](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/migrations/introspect/columns.ts#L276-L283) capture toute expression commençant et finissant par `'` (ex. `'a'::text || 'b'` après strip du dernier cast PG) comme un littéral texte.
- **Idée de fix :** Resserrer `QUOTED` à `/^'((?:[^']|'')*)'$/` (PG/SQLite/Snowflake) et `/^'((?:[^'\\]|''|\\[\s\S])*)'$/` (MySQL).

#### F-34 & F-35 (P3) — `postgres.js` raw SQL : années `>= 10000` (`+010000-...`) et dates `BC`
- **Upstream :** Drizzle [#6552](https://github.com/drizzle-team/drizzle-orm/issues/6552), [#6559](https://github.com/drizzle-team/drizzle-orm/pull/6559), Prisma [#30412](https://github.com/prisma/orm/pull/30412), [#31158](https://github.com/prisma/orm/issues/31158), [#31159](https://github.com/prisma/orm/pull/31159)
- **Déjà protégé :** Les écritures ORM typées valident le domaine `0000..9999` et `encodePostgresTemporal` convertit `0000-...` ↔ `0001-... BC`.
- **Lacune :** En SQL raw sur `postgres.js`, [src/drivers/postgres/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/postgres/index.ts#L130-L131) envoie `value.toISOString()` brut (`+010000-...` ou `-000001-...`), que PostgreSQL rejette (`22009`).
- **Idée de fix :** Normaliser les années étendues (`+010000-` → `10000-`) et les années `<= 0` (`... BC`) dans `vibormTypes.timestamp.serialize`.

#### F-36 (P3) — PG `DateStyle` non-ISO (`SQL, DMY`, `German`)
- **Upstream :** Drizzle [#6496](https://github.com/drizzle-team/drizzle-orm/issues/6496), [#6629](https://github.com/drizzle-team/drizzle-orm/pull/6629)
- **Déjà protégé :** Offsets LMT avec secondes (`+00:09:21`) et années 1–99 sont déjà décodés exactement par `datetime-physical-codec.ts` et `civilDateTimeToDate`.
- **Lacune :** Sur un serveur configuré en `DateStyle = 'SQL, DMY'`, [datetime-physical-codec.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/validation/primitives/datetime-physical-codec.ts#L118) refuse proprement (`V2006`) au lieu d'inverser jour/mois silencieusement, mais empêche la lecture.
- **Idée de fix :** Optionnel : documenter `DateStyle = ISO` comme prérequis, ou passer `options: '-c datestyle=ISO'` sur les connexions gérées.

#### F-37 (P3) — Sonde de vivacité des connexions PG idle dans le pool
- **Upstream :** Prisma [#31229](https://github.com/prisma/orm/pull/31229)
- **Déjà protégé :** `pool.on("error")` empêche les crashs, `Connection terminated unexpectedly` est mappé en `ConnectionError` retryable, et `PostgresDriver` a `recoverPostgresBegin`.
- **Lacune :** [src/drivers/pg/index.ts](file:///Users/arnaud/.t3/worktrees/viborm/rbac/src/drivers/pg/index.ts#L458-L493) ne sonde pas une connexion idle avant checkout en cas de coupure NAT/scale-to-zero sans FIN/RST.
- **Idée de fix :** Optionnel (opt-in uniquement pour ne pas payer un aller-retour sur chaque checkout) ou documenter `keepAlive: true` + `idleTimeoutMillis` + `query_timeout`.

---

## 5. Annexe A — Bugs upstream vérifiés comme DÉJÀ PROTÉGÉS dans VibORM (73 constats)

### Sécurité & Échappement
- **SQLi Enum DDL (`knex#6598`, `prisma-engines#5869/#5870`) :** Échappement complet sur PG (`pgQualify` + `escapeValue`), MySQL (`mysqlStringLiteral`), SQLite (`sqliteEnumCheckType`), SurrealDB/Snowflake (`sql.ts#L191-L222`, `postgres/index.ts#L1602-L1606`, `mysql/type-mapping.ts#L30-L32`, `sqlite/index.ts#L142-L151`).
- **SQLi `REFRESH MATERIALIZED VIEW` (`knex#6598`) :** Quoting identifiant via `this.identifiers.table(table)` (`postgres-adapter.ts#L832-L834`, `identifiers.ts#L15-L58`).
- **SQLi `CREATE VIEW` littéraux inlinés (`knex#6562/#6564`) :** `inlineLiterals` refuse `\0`, échappe `'`, `\`, `\n`, `\r` et parenthèse les nombres négatifs pour empêcher `--` (`view-definition.ts#L230-L245`, `inline-literals.ts#L81-L199`, `surrealql/view.ts#L213-L287`).
- **Prototype pollution schéma/client/drivers cœur (`prisma#31141/#31148/#31173`) :** `isValidSchemaIdentifier` + `normalizeNamespace` rejettent toutes les clés d'`Object.prototype` (`identifier.ts#L4-L96`, `record.ts#L23-L44`, `hydration.ts#L47-L67`).
- **Mot de passe URL en `argv` (`prisma#30763`) :** CLI entièrement in-process via `jiti`, aucun sous-processus schema-engine (`cli/utils.ts#L303-L309`).

### Transactions, Pools & Drivers
- **`pg` + `Pool` externe sans listener `'error'` (`knex#6595/#6597`) :** `holdClientErrors(poolClient)` attaché sur chaque client extrait en `transaction()` et `pinnedSession()` (`pg/index.ts#L138-L150,L733,L802`).
- **Connexion empoisonnée rendue au pool après timeout/erreur `BEGIN`/`COMMIT`/`ROLLBACK` (`knex#6546/#6548`, `prisma#30946/#30947/#31144/#31209`, `drizzle#6622/#6732`) :** `queryOrDiscard` (`pg/index.ts#L740-L785`), `runOrDestroy` (`mysql2/index.ts#L408-L449`), `tx.close()` (`libsql/index.ts#L262-L269`).
- **SQLite `COMMIT` échoué laissant la connexion en transaction (`knex#6544/#6545`) :** `runLocalSQLiteTransaction` vérifie `if (client.inTransaction) client.exec("ROLLBACK")` (`sqlite-utils.ts#L152-L162`).
- **Requêtes après fermeture/rollback de transaction, savepoints tardifs, `$transaction([...])` imbriqué (`prisma#30878/#30880/#30995/#31301/#31332/#30755/#31017`) :** `closeTransactionScope` synchrone + `waitForActiveOperations()` + `SavepointQueue` + `activeSavepointError` (`driver-transaction-base.ts#L525-L550`, `driver.ts#L405-L482,L554-L578`, `array-transaction.ts#L276-L312`).
- **MySQL rollback implicite sur deadlock `1213`/`1205` (`prisma#30756/#31023`) :** `TransactionBoundDriver` marque `tx._t.rb` sur toute erreur et bloque la suite + `COMMIT` (`driver.ts#L369-L481,L584-L587`).
- **`better-sqlite3` fuite de mutex sur `BEGIN` + requêtes concurrentes hors tx (`prisma#30881/#30911/#30701`) :** `SavepointQueue` libère toujours en `finally`, `serializeTransactions = true` + `AsyncLocalStorage` (`savepoint-queue.ts#L55-L104`, `connection-scope.ts#L18-L79`).
- **`pg` 8.22+ requêtes concurrentes sur un même `PoolClient` (`prisma#30925/#31112/#30930`) :** Toutes les requêtes sur `tx` passent en série par `SavepointQueue` (`driver.ts#L468-L481,L589-L604`).
- **PlanetScale HTTP session token périmé au rollback (`prisma#31354/#31362`) :** `waitForActiveOperations()` draine toute requête en vol avant `COMMIT`/`ROLLBACK` (`driver-transaction-base.ts#L539-L544`).
- **Durable Object SQLite curseur non drainé (`drizzle#6550/#6571`) & masquage d'erreur (`drizzle#6468/#6469`) :** `.toArray()` systématique et erreur originale propagée (`durable-object/index.ts#L204-L288`).
- **LibSQL `:memory:` (`prisma#30702`), rejet `undefined` (`knex#6550`), `BEGIN READ WRITE` sur replica (`drizzle#6717`) :** Tous vérifiés protégés.

### Migrations, Push, Diff & Introspection
- **Index recréé au même nom (`prisma#30972`) & `DROP COLUMN` avec `UNIQUE` modifié (`drizzle#6472`) :** Priorités `dropIndex`/`dropUniqueConstraint` respectées (`differ.ts#L463-L482,L706-L717`, `utils.ts#L94-L133`).
- **SQLite rebuild + `DROP INDEX` (`drizzle#6765`), `PRAGMA foreign_keys` multi-rebuilds (`drizzle#6621`), triggers préservés/vérifiés (`drizzle#6693`), `ADD COLUMN` défaut non constant (`drizzle#6475`, `prisma#31286/#31294`), `index ↔ uniqueIndex` (`drizzle#6557`), `DECIMAL(10,2) UNIQUE` (`drizzle#6764`), défauts texte/expression (`drizzle#6752`, `prisma#31290`), `CHECK` par table (`drizzle#6699`), `sqlite_sequence` (`knex#6560`) :** Tous déjà protégés (`sqlite/index.ts`, `sqlite/runtime.ts`, `foreign-keys.ts`, `sqlite/introspect.ts`).
- **PG colonnes générées `NOT NULL` (`drizzle#6750/#6784`), changements de type destructifs (`drizzle#6753`), intégrité du ledger SHA-256 (`drizzle#6706/#6804`), `lock_timeout` 4s (`prisma#31182/#31265`), namespace homonyme d'un rôle (`prisma#31114/#31170`), action FK par défaut `noAction` (`prisma#31285/#31292`), non-TTY CLI (`drizzle#6767`, `prisma#30940`), échappement `arrayLiteralText` (`drizzle#6788`) :** Tous déjà protégés.

### Query Engine, Relations & Batching
- **`Infinity`/`-Infinity`/`NaN` (`prisma#31389/#31390`), `OR: []` imbriqué (`prisma-engines#5879`), `notIn: []` (`knex#6565`), `updateMany` avec `data: {}` (`prisma#31378`, `prisma-engines#5880`), MySQL/MariaDB self-relation `updateMany`/`deleteMany` (`prisma#31216/#31099`, `prisma-engines#5878`), `where: { x: undefined }` sur écritures bulk (`prisma#30994`), déduplication FK / skip enfants NULL (`prisma#31122/#31160/#30761`), erreurs en chaîne dans batch (`prisma#30544`), SQLite `ON CONFLICT ... WHERE ... DO NOTHING` (`drizzle#6531`), corrélation `EXISTS`/sous-requêtes (`drizzle#6580/#6692`), `skip: 0` (`drizzle#6599`), MySQL `insertId` quand `auto_increment_increment != 1` (`drizzle#6793`), left-join première colonne NULL (`drizzle#6540`), alias de vues (`drizzle#6703`), `.toJSON()` préservé en extension (`prisma#30738/#30743`), raw suivi de modèle dans batch (`prisma#31025`) :** Tous vérifiés protégés dans Raptor 3 !

### Types, Codecs, Erreurs & Packaging
- **`postgres.js`/`bun-sql` JSONB primitives (`drizzle#6582/#6591/#6600`), PG array `NULL` (`drizzle#6460`), PGlite enum array après réouverture (`drizzle#6746`), SQLite `null` dans booléen (`drizzle#6525`), SQLite raw SQL booléen (`prisma#31382`), SQLite `BigInt` 64-bit (`prisma#31115`), floats `> 2^31` (`prisma#30945`), JSON doubles en batch (`prisma#30976`), UUID insensible à la casse en batching `findUnique` (`prisma#31247`), conflits `40001`/`40P01` au commit PG (`prisma#30716`), `mysql2` JSON (`drizzle#6789`), `better-sqlite3` `Buffer` (`prisma#30913`), `.d.mts` sans peers optionnels (`drizzle#6581`) :** Tous vérifiés protégés !

---

## 6. Annexe B — Feuille de route recommandée par lots de PRs

1. **Lot 1 — Correctifs P1 rapides et à fort ROI (1–2 jours) :**
   - `F-10` (`package.json#sideEffects` SurrealDB + Snowflake) + `F-18` (`./package.json`)
   - `F-05` (PG `EXCLUDE` `contype = 'x'`) + `F-12` (PG `nextval` unowned sequence) + `F-21` (PG `ARRAY[]` default) + `F-22` (PG `UNIQUE/PK INCLUDE` hazard)
   - `F-09` (PG `TIMETZ` offset read/write) + `F-15` (PG array parser `{NUL\L}` / `{a\,b}`)
   - `F-06` (`pg.PoolClient` mort en transaction) + `F-20` (`PgDriver` `COMMIT` → `ROLLBACK`)
2. **Lot 2 — Migrations & DDL P1 (2–3 jours) :**
   - `F-01` (FK enfant vs nouveau `UNIQUE` parent sur table existante)
   - `F-02` (ordonnancement des renames & collisions de noms dérivés)
   - `F-03` (MySQL 8 `AUTO_INCREMENT` PK `1075`)
   - `F-04` (PG `ALTER COLUMN TYPE` sous colonne générée + `withDeclaredGeneratedExpressions`)
   - `F-23` (`apply()` concurrent sur base PG vierge) + `F-19` (MySQL `NO_BACKSLASH_ESCAPES`)
3. **Lot 3 — Query Engine P1/P2 (2 jours) :**
   - `F-07` (`distinct` + `include` via `wrapBase`/`wrapChild`)
   - `F-08` (writes imbriqués sur drivers batch `holds: false`)
   - `F-13` (SQLite `json_object`/`json_array` chunking > 100 args)
   - `F-24` (`createMany` bind chunking multi-binds) + `F-25` (`returned.push(...read)`)
4. **Lot 4 — Drivers, Erreurs, Sécurité & Parité P2/P3 (1–2 jours) :**
   - `F-11` (`Object.prototype`/`__proto__` dans enums, clés composées, Studio `EXPLAIN`)
   - `F-14` (`DATABASE_URL` host vide) + `F-26` (cross-realm `v.json()`/`mysql2`/extensions) + `F-27` (`LibSQLDriver` raw `bigint`)
   - `F-16`, `F-17`, `F-28`, `F-29`, `F-30`, `F-31`, `F-32` (mapping d'erreurs MySQL/SQLite/LibSQL/Snowflake/SurrealDB & `statementIndex`)
   - `F-33`, `F-34`, `F-35` (polish `pull` `QUOTED` regex & `postgres.js` raw dates)
