use super::*;

pub(super) async fn inventory(pool: &ResidentPool, tx: &outbound::Outbound) -> Result<()> {
    for owner in pool.confirmed_exits() {
        tx.send(NodeToHubFrame::ResidentHostExited { owner })
            .await?;
    }
    let owners = pool.idle_inventory();
    if !owners.is_empty() {
        tx.send(NodeToHubFrame::ResidentInventory { owners })
            .await?;
    }
    Ok(())
}

pub(super) fn release(
    residents: &Option<Arc<ResidentPool>>,
    owner: ResidentIdentity,
    frames: &outbound::Outbound,
    running: &mut tokio::task::JoinSet<()>,
) {
    let Some(pool) = residents.as_ref() else {
        return;
    };
    if !pool.release(&owner) {
        return;
    }
    let pool = pool.clone();
    let tx = frames.clone();
    running.spawn(async move {
        if pool.wait_for_exit(&owner).await
            && tx
                .send(NodeToHubFrame::ResidentHostExited { owner })
                .await
                .is_err()
        {
            // The pool retains the proof until acknowledged. It will be
            // reported again by the next authenticated inventory.
            eprintln!("resident exit confirmation pending reconnect");
        }
    });
}
