//! When to restart a hub that exited: 1 s, doubling to a minute, and back to
//! 1 s once a run has lasted five minutes (a crash loop backs off; a hub that
//! dies once a day restarts at once).

use std::time::Duration;

pub struct Backoff {
    next: Duration,
}

const FIRST: Duration = Duration::from_secs(1);
const MAX: Duration = Duration::from_secs(60);
const HEALTHY: Duration = Duration::from_secs(300);

impl Backoff {
    pub fn new() -> Self {
        Backoff { next: FIRST }
    }

    /// The wait before the next start, given how long the last run lasted.
    pub fn after_run(&mut self, lasted: Duration) -> Duration {
        if lasted >= HEALTHY {
            self.next = FIRST;
        }
        let wait = self.next;
        self.next = (self.next * 2).min(MAX);
        wait
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doubles_to_a_minute_and_resets_after_a_healthy_run() {
        let mut b = Backoff::new();
        let quick = Duration::from_secs(2);
        let waits: Vec<u64> = (0..8).map(|_| b.after_run(quick).as_secs()).collect();
        assert_eq!(waits, vec![1, 2, 4, 8, 16, 32, 60, 60]);
        assert_eq!(b.after_run(Duration::from_secs(600)).as_secs(), 1);
        assert_eq!(b.after_run(quick).as_secs(), 2);
    }
}
