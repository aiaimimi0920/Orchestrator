//! A new resident picks from its own app-server catalog, never from the Hub or
//! a generation probe. Continuations reuse the already confirmed live thread.
use super::*;

const PRIORITY: [&str; 5] = [
    "gpt-6.3-astra",
    "gpt-6.1-sol",
    "gpt-6-astra",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
];
const MAX_PAGES: usize = 16;
const PAGE_SIZE: usize = 100;

#[derive(Default)]
struct Catalog {
    best: Option<usize>,
    cursors: Vec<String>,
}

impl Catalog {
    fn accept(&mut self, page: &Value) -> Result<bool> {
        let rows = page["data"]
            .as_array()
            .filter(|rows| rows.len() <= PAGE_SIZE)
            .context("invalid resident model catalog")?;
        for row in rows {
            let model = row["model"]
                .as_str()
                .filter(|m| !m.is_empty() && m.len() <= 256)
                .context("invalid resident model entry")?;
            let hidden = row["hidden"]
                .as_bool()
                .context("invalid model visibility")?;
            if !hidden {
                if let Some(index) = PRIORITY.iter().position(|&name| name == model) {
                    self.best = Some(self.best.map_or(index, |old| old.min(index)));
                }
            }
        }
        match page.get("nextCursor") {
            Some(Value::Null) => Ok(true),
            Some(Value::String(cursor)) if !cursor.is_empty() && cursor.len() <= 4096 => {
                ensure!(
                    !self.cursors.contains(cursor),
                    "repeated model catalog cursor"
                );
                self.cursors.push(cursor.clone());
                Ok(false)
            }
            _ => bail!("invalid resident model catalog cursor"),
        }
    }

    fn chosen(&self) -> Result<&'static str> {
        self.best
            .map(|i| PRIORITY[i])
            .context("no eligible resident model")
    }
}

pub(super) async fn select(stream: &mut Wire) -> Result<&'static str> {
    let mut catalog = Catalog::default();
    for page in 0..MAX_PAGES {
        // Turn request IDs stop below 2100 (maximum 1024 turns).
        let reply = call(
            stream,
            3000 + page as u64,
            "model/list",
            json!({
                "cursor":catalog.cursors.last(), "limit":PAGE_SIZE, "includeHidden":false
            }),
        )
        .await?;
        if catalog.accept(&reply["result"])? {
            return catalog.chosen();
        }
    }
    bail!("resident model catalog page limit exceeded")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn catalog_uses_explicit_priority_across_pages_without_hidden_models() {
        let mut catalog = Catalog::default();
        assert!(!catalog
            .accept(&json!({"data":[
            {"model":"gpt-6.3-astra","hidden":true},
            {"model":"gpt-6.2-sol","hidden":false},
            {"model":"gpt-6-astra","hidden":false}],"nextCursor":"next"}))
            .unwrap());
        assert_eq!(catalog.chosen().unwrap(), "gpt-6-astra");
        assert!(catalog
            .accept(&json!({"data":[
            {"model":"gpt-6.1-sol","hidden":false}],"nextCursor":null}))
            .unwrap());
        assert_eq!(catalog.chosen().unwrap(), "gpt-6.1-sol");
    }
    #[test]
    fn bad_or_empty_catalog_cannot_silently_select_a_default() {
        let mut catalog = Catalog::default();
        assert!(catalog
            .accept(&json!({"data":[{"model":"other","hidden":false}],"nextCursor":null}))
            .unwrap());
        assert!(catalog.chosen().is_err());
        for page in [
            json!({}),
            json!({"data":[]}),
            json!({"data":[],"nextCursor":0}),
            json!({"data":[{"model":PRIORITY[0]}],"nextCursor":null}),
        ] {
            assert!(catalog.accept(&page).is_err());
        }
        let next = json!({"data":[],"nextCursor":"same"});
        assert!(!catalog.accept(&next).unwrap());
        assert!(catalog.accept(&next).is_err());
    }
}
