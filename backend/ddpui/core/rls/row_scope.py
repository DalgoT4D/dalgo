"""Who sees which rows."""

from ddpui.models.org import Org
from ddpui.models.org_preferences import OrgPreferences
from ddpui.utils.feature_flags import get_flag_value_for_orgs


def row_access_on(org: Org) -> bool:
    """Members are filtered only when the feature flag and the org's switch are both on."""
    if not get_flag_value_for_orgs("ROW_ACCESS", [org])[org.id]:
        return False
    return OrgPreferences.objects.filter(org=org, row_access_enabled=True).exists()
