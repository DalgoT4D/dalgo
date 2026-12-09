"""Constants shared across row access."""

from ddpui.models.role_based_access import RoleSlug

# a sheet cell meaning every value of that column
EVERY_VALUE = "*"

# these roles are never filtered
UNRESTRICTED_ROLES = {RoleSlug.SUPER_ADMIN, RoleSlug.ADMIN, RoleSlug.ANALYST}

# how long a table's columns are reused before reading the warehouse again
COLUMNS_CACHE_SECONDS = 10 * 60

# preview mode: the person being previewed, and the draft upload when previewing one
PREVIEW_HEADER = "X-Row-Access-Preview"
DRAFT_HEADER = "X-Row-Access-Draft"

# server-side PDF render: who the PDF is for (an orguser id, or "external" for an outside email)
PDF_RENDER_AS_HEADER = "X-Row-Access-Pdf-As"
PDF_RENDER_EXTERNAL = "external"
RENDER_SECRET_HEADER = "X-Render-Secret"
