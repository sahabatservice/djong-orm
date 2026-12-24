export type SqlOperator =
  | '='
  | '!='
  | '<>'
  | '<'
  | '<='
  | '>'
  | '>='
  | 'LIKE'
  | 'NOT LIKE'
  | 'GLOB';

export type SortDirection = 'ASC' | 'DESC' | 'asc' | 'desc';

export type ForeignKeyAction =
  | 'CASCADE'
  | 'SET NULL'
  | 'SET DEFAULT'
  | 'RESTRICT'
  | 'NO ACTION';

export interface ForeignKeyOptions {
  onDelete?: ForeignKeyAction;
  onUpdate?: ForeignKeyAction;
}

export interface IndexDefinition {
  name?: string;
  columns: string[];
  unique?: boolean;
}

export interface RelationDefinition {
  type: 'hasMany' | 'belongsTo';
  table: string;
  foreignKey: string;
  localKey?: string;
}

export interface TableOptions {
  indexes?: Array<string | IndexDefinition>;
  relations?: Record<string, RelationDefinition>;
}

export type LogicalColumnType =
  | 'id'
  | 'text'
  | 'integer'
  | 'real'
  | 'boolean'
  | 'json'
  | 'timestamp';

export class ColumnBuilder {
  readonly logicalType: LogicalColumnType;
  readonly sqlType: string;
  isPrimaryKey: boolean;
  isAutoIncrement: boolean;
  isNotNull: boolean;
  isUnique: boolean;
  hasDefault: boolean;
  defaultValue: unknown;
  foreignKey: {
    table: string;
    column: string;
    onDelete?: string;
    onUpdate?: string;
  } | null;

  constructor(logicalType: LogicalColumnType, sqlType: string);
  notNull(): this;
  unique(): this;
  default(val: unknown): this;
  references(target: string, options?: ForeignKeyOptions): this;
  toColumnSql(columnName: string): string;
}

export const col: {
  id(): ColumnBuilder;
  text(): ColumnBuilder;
  integer(): ColumnBuilder;
  real(): ColumnBuilder;
  boolean(): ColumnBuilder;
  json(): ColumnBuilder;
  timestamp(): ColumnBuilder;
};

export class TableDefinition {
  readonly name: string;
  readonly columns: Record<string, ColumnBuilder>;
  readonly primaryKey: string;
  readonly indexes: Array<{ name: string; columns: string[]; unique: boolean }>;
  readonly relations: Record<string, RelationDefinition>;

  constructor(
    name: string,
    columns: Record<string, ColumnBuilder>,
    options?: TableOptions
  );

  toCreateSql(): string;
  encodeValue(columnName: string, value: unknown): unknown;
  encodeRow(row: Record<string, unknown>): Record<string, unknown>;
  decodeRow<T = Record<string, unknown>>(row: Record<string, unknown> | null | undefined): T | null;
}

export function defineTable(
  name: string,
  columns: Record<string, ColumnBuilder>,
  options?: TableOptions
): TableDefinition;

export interface CompiledQuery {
  sql: string;
  params: unknown[];
}

export interface PaginationOptions {
  page?: number;
  perPage?: number;
}

export interface PaginationMeta {
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
  hasNext: boolean;
  hasPrev: boolean;
}

export interface PaginatedResult<T = Record<string, unknown>> {
  data: T[];
  meta: PaginationMeta;
}

export interface UpsertOptions {
  conflictTarget: string | string[];
  updateColumns?: string[];
}

export interface WriteResult {
  changes: number;
}

export interface RawWriteResult {
  changes: number;
  lastInsertRowid: number;
}

export class QueryBuilder<T = Record<string, unknown>> {
  constructor(db: Database, tableOrName: string | TableDefinition);

  select(...cols: Array<string | string[]>): this;
  where(filter: Record<string, unknown>): this;
  where(col: string, val: unknown): this;
  where(col: string, op: SqlOperator, val: unknown): this;
  orWhere(filter: Record<string, unknown>): this;
  orWhere(col: string, val: unknown): this;
  orWhere(col: string, op: SqlOperator, val: unknown): this;
  whereIn(col: string, vals: unknown[]): this;
  whereNull(col: string): this;
  whereNotNull(col: string): this;
  whereLike(col: string, pattern: string): this;
  join(table: string, leftCol: string, op: SqlOperator, rightCol: string): this;
  leftJoin(table: string, leftCol: string, op: SqlOperator, rightCol: string): this;
  orderBy(col: string, dir?: SortDirection): this;
  groupBy(...cols: Array<string | string[]>): this;
  limit(n: number): this;
  offset(n: number): this;
  with(...relationNames: Array<string | string[]>): this;
  allowFullTableWrite(): this;
  toSql(): CompiledQuery;
  all(): T[];
  first(): T | null;
  count(): number;
  exists(): boolean;
  paginate(options?: PaginationOptions): PaginatedResult<T>;
  insert(row: Record<string, unknown>): T;
  insert(rows: Array<Record<string, unknown>>): T[];
  upsert(row: Record<string, unknown>, options: UpsertOptions): T;
  update(patch: Record<string, unknown>): WriteResult;
  delete(): WriteResult;
}

export interface Migration {
  name: string;
  up: string | ((db: Database) => void);
  down?: string | ((db: Database) => void);
}

export interface AppliedMigrationRecord {
  name: string;
  checksum: string;
  applied_at: string;
}

export interface MigrationStatus {
  applied: AppliedMigrationRecord[];
  pending: string[];
}

export function computeMigrationChecksum(migration: Migration): string;

export class Migrator {
  constructor(db: Database, migrations?: Migration[]);
  status(): MigrationStatus;
  up(): string[];
  down(steps?: number): string[];
}

export interface DatabaseOptions {
  filename?: string;
  wal?: boolean;
  foreignKeys?: boolean;
  tables?: TableDefinition[];
}

export class Database {
  readonly filename: string;

  constructor(options?: DatabaseOptions);
  registerTable(tableDef: TableDefinition): this;
  getTable(name: string): TableDefinition | undefined;
  sync(): void;
  from<T = Record<string, unknown>>(tableOrName: string | TableDefinition): QueryBuilder<T>;
  table<T = Record<string, unknown>>(name: string): QueryBuilder<T>;
  transaction<R>(fn: (db: Database) => R): R;
  raw(sql: string, params?: unknown[]): Array<Record<string, unknown>> | RawWriteResult;
  exec(sql: string): void;
  migrator(migrations: Migration[]): Migrator;
  close(): void;
}

export function createDatabase(options?: DatabaseOptions): Database;

export function assertIdentifier(name: string): string;
export function quoteIdent(name: string): string;
export function quoteSelectExpr(expr: string): string;
export function assertOperator(op: string): SqlOperator;
export function assertDirection(dir: string): 'ASC' | 'DESC';
export function assertFkAction(action: string): ForeignKeyAction;
export function sanitizePayload(obj: Record<string, unknown>): Record<string, unknown>;
