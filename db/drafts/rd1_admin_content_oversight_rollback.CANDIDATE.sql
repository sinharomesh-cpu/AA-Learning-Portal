-- LOCAL CANDIDATE rollback for rd1_admin_content_oversight.CANDIDATE.sql. NOT A MIGRATION.
-- One statement. Restores the permission list of migration 0006. It FAILS, changing nothing, while
-- any Admin still holds 'content_oversight' (the restored CHECK is validated against every row):
-- the Super Admin removes that permission from those Admins first.
ALTER TABLE admin_permissions
  DROP CONSTRAINT admin_permissions_permissions_check,
  ADD CONSTRAINT admin_permissions_permissions_check
    CHECK (permissions <@ ARRAY['accounts', 'teacher_approvals', 'audit_log']::text[]);
