from logging.config import fileConfig

from sqlalchemy import engine_from_config, pool
from sqlalchemy.engine import make_url

from alembic import context
from app.core.config import settings
from app.models import (  # noqa: F401 - register models
    agent_plugin,
    agent_project_binding,
    ai_provider,
    api_key,
    app_setting,
    audit,
    channel,
    distributed_state,
    hosted_runtime,
    memory,
    platform_idempotency,
    platform_workload_auth,
    principal_lifecycle,
    project,
    project_invitation,
    project_membership,
    project_share_link,
    runtime_observation,
    session,
    session_share,
    skill,
    user,
    vault,
)
from app.models.base import Base

config = context.config
database_url = make_url(settings.database_url)
# SQLAlchemy 2.1 defaults to psycopg 3 for a bare postgresql URL.
if database_url.drivername in {"postgresql", "postgresql+asyncpg"}:
    database_url = database_url.set(drivername="postgresql+psycopg2")
config.set_main_option(
    "sqlalchemy.url", database_url.render_as_string(hide_password=False).replace("%", "%%")
)

if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def run_migrations_offline() -> None:
    url = config.get_main_option("sqlalchemy.url")
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    connectable = engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )
    with connectable.connect() as connection:
        context.configure(connection=connection, target_metadata=target_metadata)
        with context.begin_transaction():
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
