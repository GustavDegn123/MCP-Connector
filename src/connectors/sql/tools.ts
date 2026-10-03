import * as z from "zod/v4";
import { type ConnectorTool, defineUserTool } from "../../tools/types.js";
import { executeReadOnlyQuery, formatTable, withUserPool } from "./connection.js";

export const listSchemasSchema = z.object({});

export const listTablesSchema = z.object({
  schema: z.string().min(1).max(128).default("dbo").describe("Schema-navn, fx dbo"),
});

export const describeTableSchema = z.object({
  table: z.string().min(1).max(128).describe("Tabelnavn uden schema, fx Kunder"),
  schema: z.string().min(1).max(128).default("dbo").describe("Schema-navn, fx dbo"),
});

export const queryDatabaseSchema = z.object({
  query: z.string().min(1).max(20_000).describe("SELECT-forespørgsel. Kun læsning, max 100 rækker."),
});

// --- SQL Server-kald: tager brugerens id; forbindelsen slås op i sql_connections ---

export async function listSchemas(userId: string): Promise<string> {
  return withUserPool(userId, async (pool) =>
    formatTable(await pool.request().query("SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA ORDER BY SCHEMA_NAME")),
  );
}

export async function listTables(userId: string, { schema }: z.output<typeof listTablesSchema>): Promise<string> {
  return withUserPool(userId, async (pool) =>
    formatTable(
      await pool
        .request()
        .input("schema", schema)
        .query(
          "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = @schema ORDER BY TABLE_SCHEMA, TABLE_NAME",
        ),
    ),
  );
}

export async function describeTable(userId: string, { table, schema }: z.output<typeof describeTableSchema>): Promise<string> {
  return withUserPool(userId, async (pool) => {
    const columns = await pool
      .request()
      .input("schema", schema)
      .input("table", table)
      .query(
        "SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE, COLUMN_DEFAULT FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @table ORDER BY ORDINAL_POSITION",
      );
    if (columns.recordset.length === 0) return `Tabellen ${schema}.${table} findes ikke (eller du har ikke adgang til den).`;

    const constraints = await pool
      .request()
      .input("schema", schema)
      .input("table", table)
      .query(
        `SELECT tc.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE, kcu.COLUMN_NAME
         FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
         JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
           ON kcu.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
         WHERE tc.TABLE_SCHEMA = @schema AND tc.TABLE_NAME = @table
         ORDER BY tc.CONSTRAINT_TYPE, tc.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`,
      );

    const parts = [`Kolonner i ${schema}.${table}:\n\n${formatTable(columns)}`];
    if (constraints.recordset.length > 0) parts.push(`Constraints:\n\n${formatTable(constraints)}`);
    return parts.join("\n\n");
  });
}

export async function queryDatabase(userId: string, { query }: z.output<typeof queryDatabaseSchema>): Promise<string> {
  return executeReadOnlyQuery(userId, query);
}

export const sqlTools: ConnectorTool[] = [
  defineUserTool({
    name: "list_schemas",
    description: "Viser tilgængelige database-schemas",
    schema: listSchemasSchema,
    annotations: { readOnlyHint: true },
    run: listSchemas,
  }),
  defineUserTool({
    name: "list_tables",
    description: "Viser alle tabeller i databasen",
    schema: listTablesSchema,
    annotations: { readOnlyHint: true },
    run: listTables,
  }),
  defineUserTool({
    name: "describe_table",
    description: "Viser kolonner, datatyper og constraints for en tabel",
    schema: describeTableSchema,
    annotations: { readOnlyHint: true },
    run: describeTable,
  }),
  defineUserTool({
    name: "query_database",
    description: "Kører en read-only SQL-forespørgsel (kun SELECT)",
    schema: queryDatabaseSchema,
    annotations: { readOnlyHint: true },
    run: queryDatabase,
  }),
];
