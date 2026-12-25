'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { SchemaField, TableStructure } from '@/types/explore';

// Allow-list fields at every level. Preview rows, distribution values, default
// expressions and future additions to the API response must stay out of prompts.
function schemaField(field: SchemaField): SchemaField {
  return {
    name: field.name,
    data_type: field.data_type,
    nullable: field.nullable,
    has_default: field.has_default,
    fields: field.fields?.map(schemaField),
  };
}

export function schemaJson(structure: TableStructure) {
  return JSON.stringify(
    {
      dialect: structure.dialect,
      schema: structure.schema,
      table: structure.table,
      qualified_name: structure.qualified_name,
      columns: structure.columns.map(schemaField),
      primary_key: structure.primary_key,
      unique_keys: structure.unique_keys,
      foreign_keys: structure.foreign_keys?.map((key) => ({
        columns: key.columns,
        referenced_schema: key.referenced_schema,
        referenced_table: key.referenced_table,
        referenced_columns: key.referenced_columns,
      })),
      constraints_enforced: structure.constraints_enforced,
    },
    null,
    2
  );
}

export function CopySchemaButton({ structure }: { structure: TableStructure }) {
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    const text = schemaJson(structure);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
      setManual(text);
    }
  }

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-8 shrink-0 gap-1.5 border-primary/30 text-[13px] normal-case text-teal-800 hover:bg-primary/10 hover:text-teal-900"
        title="Copy the full table schema, including keys and data types. Excludes data values."
        data-testid="copy-schema-json"
        onClick={copy}
      >
        {copied ? <Check /> : <Copy />}
        <span aria-live="polite">{copied ? 'Schema copied' : 'Copy schema JSON'}</span>
      </Button>
      <Dialog open={!!manual} onOpenChange={(open) => !open && setManual('')}>
        <DialogContent
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            input.current?.focus();
            input.current?.select();
          }}
        >
          <DialogHeader>
            <DialogTitle>Copy schema JSON</DialogTitle>
            <DialogDescription>
              Clipboard access is unavailable. Press ⌘C or Ctrl+C to copy the selected schema.
            </DialogDescription>
          </DialogHeader>
          <textarea
            ref={input}
            readOnly
            aria-label="Table schema JSON"
            className="h-72 w-full resize-y rounded-md border border-primary/25 p-3 font-mono text-xs"
            value={manual}
            onFocus={(event) => event.target.select()}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
