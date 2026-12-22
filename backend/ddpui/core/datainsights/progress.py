"""Short-lived column statistics shared by the API and its worker."""

import json

from ddpui.models.tasks import TaskProgressHashPrefix
from ddpui.utils.redis_client import RedisClient

INSIGHTS_TTL = 600


class InsightsProgress:
    """A separate Redis list lets each task expire even under continuous use."""

    def __init__(self, task_id: str):
        self.key = f"{TaskProgressHashPrefix.DATAINSIGHTS}:{task_id}"

    def add(self, progress: dict) -> None:
        """Write a progress event and its expiry in one transaction."""
        with RedisClient.get_instance().pipeline() as pipe:
            pipe.rpush(self.key, json.dumps(progress))
            pipe.expire(self.key, INSIGHTS_TTL)
            pipe.execute()

    def fetch(self) -> list[dict]:
        """Only the initiating membership may read this task's progress."""
        return [json.loads(item) for item in RedisClient.get_instance().lrange(self.key, 0, -1)]
