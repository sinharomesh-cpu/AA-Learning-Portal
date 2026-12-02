-- Migration 0041 (RD-1, written 14 Nov 2026): the Admin permission "Concept diagram oversight".
-- Revert: db/rollback/0041_revert_rd1_admin_content_oversight.sql. Any later migration that redefines
-- admin_permissions_permissions_check must keep 'content_oversight' in the list.
-- PO direction (14 Nov 2026, Q4a): oversight of concept diagrams is an explicit permission; an
-- active Admin account does not have it unless the Super Admin ticks it. The Super Admin has every
-- permission implicitly, as before. This file only widens the list of permissions that may be
-- stored (the CHECK created by migration 0006); it grants nothing to anyone.
-- One statement, so it is atomic under any client.
ALTER TABLE admin_permissions
  DROP CONSTRAINT admin_permissions_permissions_check,
  ADD CONSTRAINT admin_permissions_permissions_check
    CHECK (permissions <@ ARRAY['accounts', 'teacher_approvals', 'audit_log', 'content_oversight']::text[]);
