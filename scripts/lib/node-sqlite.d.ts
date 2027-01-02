// Minimal ambient types for Node's experimental node:sqlite module.
// The project's main tsconfig targets Workers types, so the drill scripts
// declare the small subset of the API they use instead of pulling node types.
declare module "node:sqlite" {
  export class StatementSync {
    run(...params: unknown[]): {
      changes: number;
      lastInsertRowid: number | bigint;
    };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  }
  export class DatabaseSync {
    constructor(location: string);
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}
