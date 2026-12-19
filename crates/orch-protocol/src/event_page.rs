use crate::TaskEvent;

pub const LOG_LINE_BYTES: usize = 16 * 1024;
pub const LOG_BATCH_BYTES: usize = 128 * 1024;
pub const LOG_BATCH_ENTRIES: usize = 64;

/// Keep both child output and server-generated records within a per-row
/// budget. Never split a character or grow beyond that budget with a suffix.
pub fn log_preview(mut line: String) -> String {
    const SUFFIX: &str = "...[truncated]";
    if line.len() > LOG_LINE_BYTES {
        let mut cut = LOG_LINE_BYTES - SUFFIX.len();
        while !line.is_char_boundary(cut) {
            cut -= 1;
        }
        line.truncate(cut);
        line.push_str(SUFFIX);
        line.shrink_to_fit();
    }
    line
}

/// One extra row tells callers whether they should continue. Sequence
/// numbers are global across tasks: a gap is never a pagination signal.
#[derive(Clone, Copy, Debug)]
pub struct EventLimit {
    count: usize,
    tail: bool,
}

impl EventLimit {
    pub const MAX: u64 = 64;
    pub fn parse(n: u64) -> Result<Self, &'static str> {
        if (1..=Self::MAX).contains(&n) {
            Ok(Self {
                count: n as usize,
                tail: false,
            })
        } else {
            Err("event limit must be an integer from 1 to 64")
        }
    }

    pub fn fetch_rows(self) -> usize {
        self.count + 1
    }

    pub fn latest(mut self) -> Self {
        self.tail = true;
        self
    }

    pub fn is_tail(self) -> bool {
        self.tail
    }

    pub fn page(self, after_seq: u64, mut events: Vec<TaskEvent>) -> EventPage {
        let overflow = events.len() > self.count;
        let earlier = self.tail && overflow;
        if earlier {
            events.drain(..events.len() - self.count);
        } else {
            events.truncate(self.count);
        }
        let next = events.last().map_or(after_seq, |e| e.seq);
        EventPage {
            events,
            more: overflow && !self.tail,
            earlier,
            next,
        }
    }
}

#[derive(Debug)]
pub struct EventPage {
    pub events: Vec<TaskEvent>,
    pub more: bool,
    pub earlier: bool,
    pub next: u64,
}
