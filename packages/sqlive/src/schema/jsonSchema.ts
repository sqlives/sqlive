import type { CollectionSchema, FieldDef, FieldKind } from './fields';

/** The JSON schema shape {@link fromJsonSchema} reads: the format RxDB uses. */
export type JsonSchema = {
  version?: number;
  primaryKey: string | { key: string; fields: string[]; separator?: string };
  type?: string;
  properties: Record<string, any>;
  required?: string[];
  indexes?: (string | string[])[];
};

export type FromJsonSchemaOptions = {
  /**
   * `indexed` (the default) keeps a column only for fields an index uses. `all` keeps one for
   * every top-level scalar: more bytes per row, and filters on unindexed fields read a column
   * instead of the JSON.
   */
  columns?: 'indexed' | 'all';
};

const KINDS: Record<string, FieldKind> = {
  string: 'string',
  integer: 'int',
  number: 'float',
  boolean: 'boolean',
  array: 'array',
  object: 'object',
};

const fieldOf = (property: any, required: boolean): FieldDef => {
  const types: string[] = Array.isArray(property?.type) ? property.type : [property?.type];
  const main = types.find((type) => type !== 'null');
  const def: FieldDef = { kind: (main && KINDS[main]) || 'json' };
  if (types.includes('null')) def.nullable = true;
  if (!required) def.optional = true;
  if (def.kind === 'array') def.item = property.items ? fieldOf(property.items, true) : { kind: 'json' };
  if (def.kind === 'object') {
    if (!property.properties) def.kind = 'json';
    else def.fields = fieldsOf(property.properties, property.required || []);
  }
  return def;
};

const fieldsOf = (properties: Record<string, any>, required: string[]): Record<string, FieldDef> =>
  Object.fromEntries(Object.keys(properties).map((key) => [key, fieldOf(properties[key], required.includes(key))]));

/** Turns a JSON schema in RxDB's format into a collection schema, so existing schemas carry over. */
export function fromJsonSchema<Doc = any>(
  schema: JsonSchema,
  options: FromJsonSchemaOptions = {}
): CollectionSchema<Doc> {
  const fields = fieldsOf(schema.properties || {}, schema.required || []);
  const primaryKey = typeof schema.primaryKey === 'string' ? schema.primaryKey : schema.primaryKey.key;
  if (fields[primaryKey]) delete fields[primaryKey].optional;
  if (options.columns === 'all') {
    Object.values(fields).forEach((field) => {
      if (field.kind !== 'json' && field.kind !== 'array' && field.kind !== 'object') field.column = true;
    });
  }
  return {
    version: schema.version ?? 0,
    primaryKey,
    compositeKey:
      typeof schema.primaryKey === 'string'
        ? undefined
        : { fields: schema.primaryKey.fields, separator: schema.primaryKey.separator ?? '|' },
    fields,
    indexes: (schema.indexes || []).map((index) => (Array.isArray(index) ? index.slice() : [index])),
  };
}
