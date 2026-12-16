// The monitor.documents row as the documents routes read it: the row shape and the one
// column list every statement selects or returns.

import { Prisma } from "../../generated/prisma/client.js";

export interface ClaudedDocDbRow {
  id: bigint;
  title: string;
  author: string;
  created_at: Date;
  content_hash: string;
  html_path: string;
  md_copy_path: string | null;
  last_synced_at: Date | null;
  // raw exposure bit — exposed/hidden (new) or legacy ops/public/agent-only.
  // read-side computeResponseAudience normalizes by format (DB column keeps NULL/legacy).
  audience: string | null;
  inserted_at: Date;
  // self-ref FK to predecessor. NULL = chain root · BigInt = predecessor id (ON DELETE SET NULL).
  supersedes_id: bigint | null;
  // work stage (NOT NULL DEFAULT 'doc_review'). Terminal-transition cascade target.
  doc_status: string;
  // model id behind the last status action · NULL = unknown.
  last_status_model: string | null;
  // group folder linkage. NULL = ungrouped · BigInt = root doc id (FK ON DELETE SET NULL).
  // self-reference allowed (root row where folder_id == id).
  folder_id: bigint | null;
  // explicit 0-based position within group. NULL = unset (created_at fallback).
  display_order: number | null;
}

// Single SoT for the column list (SELECT + INSERT/UPDATE/DELETE RETURNING).
// Updating only this constant keeps every site in sync (drift guard); 1:1 with
// ClaudedDocDbRow. doc_status surfaces as string via ::text cast (the mapper narrows).
export const CLAUDED_DOC_SELECT_COLUMNS: Prisma.Sql = Prisma.sql`
  id, title, author, created_at,
  content_hash, html_path, md_copy_path,
  last_synced_at, audience, inserted_at, supersedes_id,
  doc_status::text AS doc_status, last_status_model, folder_id, display_order
`;
