from datetime import timedelta
from typing import Literal
from fastapi import HTTPException
from pydantic import AwareDatetime, Field, BaseModel, ConfigDict

from storage import TENANT, connect


class History(BaseModel):
    model_config = ConfigDict(extra="forbid")
    start: AwareDatetime
    end: AwareDatetime
    device: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9-]{0,47}$")
    source: Literal["all","poll","syslog","trap"] = "all"
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=50, ge=1, le=500)


def read(q, role):
    if not timedelta(0) < q.end-q.start <= timedelta(days=31):
        raise HTTPException(422, "Select a positive range of up to 31 days.")
    with connect() as db:
        rows = db.execute("""SELECT r.name AS device,n.observed_at,n.received_at,n.id,n.source,
            coalesce(m.origin,'simulator') AS origin,n.detail,n.kafka_topic,n.kafka_partition,n.kafka_offset
            FROM network_observations n JOIN resources r ON (n.tenant_id,n.resource_id)=(r.tenant_id,r.id)
            LEFT JOIN monitored_devices m ON (n.tenant_id,n.resource_id)=(m.tenant_id,m.resource_id)
            WHERE n.tenant_id=%s AND n.observed_at >= %s AND n.observed_at < %s
              AND (%s OR m.origin IS DISTINCT FROM 'physical')
              AND (%s='all' OR n.source=%s) AND (%s::text IS NULL OR r.name=%s)
            ORDER BY n.observed_at DESC,n.id DESC OFFSET %s LIMIT %s""",
            (TENANT,q.start,q.end,role=="operator",q.source,q.source,q.device,q.device,q.offset,q.limit+1)).fetchall()
    return {"rows":rows[:q.limit],"more":len(rows)>q.limit,"offset":q.offset,"limit":q.limit}
