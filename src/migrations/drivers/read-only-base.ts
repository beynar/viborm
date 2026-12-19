import type { AnyDriver } from "../../drivers/driver";
import type { MigrationError } from "../../errors";
import { MigrationDriver } from "./base";

/** Catalog-only drivers cannot lower migration operations or probe a push. */
export abstract class ReadOnlyMigrationDriver extends MigrationDriver {
  protected abstract refusal(what: string): MigrationError;

  tableHoldsRows(_producer: AnyDriver, _table: string): Promise<boolean> {
    return Promise.reject(this.refusal("push"));
  }

  undeclaredValue(): Promise<undefined> {
    return Promise.reject(this.refusal("push"));
  }

  generateAcquireLock(): never {
    throw this.refusal("take a migration lock");
  }

  generateReleaseLock(): never {
    throw this.refusal("take a migration lock");
  }

  generateDropTableSQL(): never {
    throw this.refusal("drop a table");
  }

  generateDropEnumSQL(): never {
    throw this.refusal("drop an enum");
  }

  generateCreateTable(): never {
    throw this.refusal("create a table");
  }
  generateDropTable(): never {
    throw this.refusal("drop a table");
  }
  generateRenameTable(): never {
    throw this.refusal("rename a table");
  }
  generateAddColumn(): never {
    throw this.refusal("add a column");
  }
  generateDropColumn(): never {
    throw this.refusal("drop a column");
  }
  generateRenameColumn(): never {
    throw this.refusal("rename a column");
  }
  generateAlterColumn(): never {
    throw this.refusal("alter a column");
  }
  generateCreateIndex(): never {
    throw this.refusal("create an index");
  }
  generateDropIndex(): never {
    throw this.refusal("drop an index");
  }
  generateAddForeignKey(): never {
    throw this.refusal("add a foreign key");
  }
  generateDropForeignKey(): never {
    throw this.refusal("drop a foreign key");
  }
  generateAddUniqueConstraint(): never {
    throw this.refusal("add a unique constraint");
  }
  generateDropUniqueConstraint(): never {
    throw this.refusal("drop a unique constraint");
  }
  generateAddPrimaryKey(): never {
    throw this.refusal("add a primary key");
  }
  generateDropPrimaryKey(): never {
    throw this.refusal("drop a primary key");
  }
  generateCreateView(): never {
    throw this.refusal("create a view");
  }
  generateDropView(): never {
    throw this.refusal("drop a view");
  }
  generateCreateEnum(): never {
    throw this.refusal("create an enum");
  }
  generateDropEnum(): never {
    throw this.refusal("drop an enum");
  }
  generateAlterEnum(): never {
    throw this.refusal("alter an enum");
  }
}
