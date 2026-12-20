import type { AnyDriver } from "../../drivers/driver";
import { MigrationError, VibORMErrorCode } from "../../errors";
import { MigrationDriver } from "./base";
import { defineCapabilities, type MigrationCapabilities } from "./types";

/** Catalog-only drivers cannot lower migration operations or probe a push. */
export abstract class ReadOnlyMigrationDriver extends MigrationDriver {
  protected abstract readonly label: string;
  readonly capabilities: MigrationCapabilities = defineCapabilities({
    introspectionReadsConstraintNames: false,
  });

  protected refusal(what: string): MigrationError {
    return new MigrationError(
      `${this.label} cannot ${what} here. VibORM only reads ${this.label}.`,
      VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      { meta: { dialect: this.dialect, operation: what } }
    );
  }

  generateInventoryEnums(): null {
    return null;
  }

  getDefaultExpression(): undefined {
    return undefined;
  }

  getEnumColumnType(): never {
    throw this.refusal("generate enums");
  }

  mapScalarType(): never {
    throw this.refusal("generate column types");
  }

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
