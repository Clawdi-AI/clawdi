"""Schedule purging of retained data for deleted principals.

Expand-only. Existing lifecycles keep ``purge_due_at`` NULL and are therefore
never purged by the worker; there is deliberately no backfill.

Revision ID: a3d7e1f5b9c2
Revises: e6b4d2a8c913
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "a3d7e1f5b9c2"
down_revision: str | Sequence[str] | None = "e6b4d2a8c913"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TIMESTAMP_COLUMNS = (
    "purge_due_at",
    "next_purge_attempt_at",
    "purge_claimed_at",
    "purge_data_deleted_at",
    "purge_completed_at",
)


def upgrade() -> None:
    for name in _TIMESTAMP_COLUMNS:
        op.add_column(
            "principal_lifecycles",
            sa.Column(name, sa.DateTime(timezone=True), nullable=True),
        )
    op.add_column(
        "principal_lifecycles",
        sa.Column("purge_attempts", sa.Integer(), server_default="0", nullable=False),
    )
    op.add_column(
        "principal_lifecycles",
        sa.Column("purge_claim_id", sa.String(length=64), nullable=True),
    )
    op.create_check_constraint(
        "ck_principal_lifecycles_purge",
        "principal_lifecycles",
        "purge_attempts >= 0 AND "
        "(purge_claim_id IS NULL) = (purge_claimed_at IS NULL) AND "
        "(purge_due_at IS NULL OR cleanup_completed_at IS NOT NULL) AND "
        "(purge_due_at IS NOT NULL OR (purge_claim_id IS NULL "
        "AND purge_data_deleted_at IS NULL AND purge_completed_at IS NULL)) AND "
        "(purge_completed_at IS NULL OR purge_claim_id IS NULL)",
    )
    op.create_index(
        "ix_principal_lifecycles_purge_due",
        "principal_lifecycles",
        ["purge_due_at"],
        postgresql_where=sa.text("purge_due_at IS NOT NULL AND purge_completed_at IS NULL"),
    )
    op.create_table(
        "principal_purge_files",
        sa.Column("lifecycle_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("file_key", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(["lifecycle_id"], ["principal_lifecycles.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("lifecycle_id", "file_key"),
    )


def downgrade() -> None:
    # The owning rows are already gone, so this table is the only list of objects
    # still to delete. Refuse to lose it. Dropping due times only stops purging.
    if op.get_bind().scalar(sa.text("SELECT EXISTS (SELECT 1 FROM principal_purge_files)")):
        raise RuntimeError("principal data purges must finish before downgrade")
    op.drop_table("principal_purge_files")
    op.drop_index("ix_principal_lifecycles_purge_due", table_name="principal_lifecycles")
    op.drop_constraint("ck_principal_lifecycles_purge", "principal_lifecycles", type_="check")
    op.drop_column("principal_lifecycles", "purge_claim_id")
    op.drop_column("principal_lifecycles", "purge_attempts")
    for name in reversed(_TIMESTAMP_COLUMNS):
        op.drop_column("principal_lifecycles", name)
