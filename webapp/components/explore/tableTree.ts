import type { TreeNode, WarehouseTable } from '@/types/explore';

// Schema and table names can contain dots and dashes. Never split a display label to identify a tab.
export function tableNodeId(schema: string, table: string) {
  return JSON.stringify([schema, table]);
}

export function buildTableTree(tables: WarehouseTable[], canvas: boolean): TreeNode[] {
  const groups = new Map<string, TreeNode[]>();
  for (const { id, schema, name, type } of tables) {
    let children = groups.get(schema);
    if (!children) {
      children = [];
      groups.set(schema, children);
    }
    children.push({ id: canvas ? id : tableNodeId(schema, name), schema, name, type });
  }
  const schemas = Array.from(groups, ([schema, children]) => ({
    id: `schema-${schema}`,
    schema,
    children,
  }));
  return canvas && schemas.length ? [{ id: 'root', schema: 'Data', children: schemas }] : schemas;
}

export function matchesTable({ schema, name }: TreeNode, term: string) {
  return Boolean(name && `${schema}.${name}`.toLowerCase().includes(term));
}
