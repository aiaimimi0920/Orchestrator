use super::*;

// Same half-open lease as account/loom-registry.mjs. Filter at the SQL
// boundary: unauthorized catalog bytes must never reach the MCP serializer.
const LEASE_MS: i64 = 300_000;

#[derive(Deserialize)]
struct SqlLoomRow {
    loom_id: String,
    label: String,
    binding_version: i64,
    enrollment_generation: i64,
    last_enrolled_at: i64,
    catalog_revision: Option<i64>,
    published_at_ms: Option<i64>,
    catalog_json: Option<String>,
}

pub(super) fn list(
    state: &State,
    now_ms: u64,
) -> std::result::Result<Vec<LoomDomainEntry>, String> {
    let now = i64::try_from(now_ms).map_err(|_| "invalid clock")?;
    let rows: Vec<SqlLoomRow> = state
        .storage()
        .sql()
        .exec(
            "SELECT r.loom_id, r.label, r.binding_version, r.enrollment_generation, r.last_enrolled_at,
                    c.catalog_revision, c.published_at_ms, c.catalog_json
             FROM orch_loom_registry r
             LEFT JOIN orch_loom_catalog_access a ON a.loom_id = r.loom_id
             LEFT JOIN orch_loom_catalog c ON c.loom_id = r.loom_id AND a.enabled = 1
                 AND r.last_enrolled_at > ?1 AND r.last_enrolled_at <= ?2
                 AND c.published_at_ms BETWEEN r.last_enrolled_at AND ?2
             ORDER BY r.last_enrolled_at DESC, r.loom_id ASC",
            vec![
                SqlStorageValue::Integer(now - LEASE_MS),
                SqlStorageValue::Integer(now),
            ],
        )
        .map_err(|e| e.to_string())?
        .to_array()
        .map_err(|e| e.to_string())?;
    rows.into_iter().map(project).collect()
}

fn positive(value: i64) -> std::result::Result<u64, String> {
    if !(1..=9_007_199_254_740_991).contains(&value) {
        return Err("invalid Loom metadata".into());
    }
    Ok(value as u64)
}

fn project(r: SqlLoomRow) -> std::result::Result<LoomDomainEntry, String> {
    if !is_valid_loom_id(&r.loom_id) {
        return Err("invalid stored Loom ID".into());
    }
    let (catalog_state, hosts) = match (r.catalog_revision, r.published_at_ms, r.catalog_json) {
        (None, None, None) => (LoomCatalogState::Unavailable, Vec::new()),
        (Some(_), Some(_), Some(json)) => (
            LoomCatalogState::Valid,
            serde_json::from_str(&json).map_err(|_| "invalid stored Loom resource catalog")?,
        ),
        _ => return Err("incomplete stored Loom resource catalog".into()),
    };
    Ok(LoomDomainEntry {
        loom_id: r.loom_id,
        label: r.label,
        binding_version: positive(r.binding_version)?,
        enrollment_generation: positive(r.enrollment_generation)?,
        last_enrolled_at: positive(r.last_enrolled_at)?,
        state: LoomRegistrationState::Registered,
        uplink_connected: false,
        online: None,
        can_execute: false,
        catalog_state,
        catalog_revision: r.catalog_revision.map(positive).transpose()?,
        published_at_ms: r.published_at_ms.map(positive).transpose()?,
        hosts,
    })
}
