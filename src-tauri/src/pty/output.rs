use parking_lot::{Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

// A PTY hands its output over in small reads (at most 1 KiB each on macOS, so
// thousands per megabyte). Forwarding every read as its own event floods the
// webview, so the reader thread drops them here and the emitter thread takes
// them out in batches: a batch leaves once the output pauses for `QUIET`, or
// after `MAX_WAIT` / `BATCH_BYTES` while it keeps coming.

const QUIET: Duration = Duration::from_millis(2);
const MAX_WAIT: Duration = Duration::from_millis(10);
const BATCH_BYTES: usize = 128 * 1024;
/// Past this the reader stops draining the PTY, which holds the process back
/// on its side instead of growing the queue without bound.
const PENDING_LIMIT: usize = 1024 * 1024;

#[derive(Default)]
struct State {
    bytes: Vec<u8>,
    closed: bool,
}

#[derive(Default)]
pub(super) struct OutputQueue {
    state: Mutex<State>,
    changed: Condvar,
}

impl OutputQueue {
    pub(super) fn push(&self, bytes: &[u8]) {
        let mut state = self.state.lock();
        while state.bytes.len() >= PENDING_LIMIT && !state.closed {
            self.changed.wait(&mut state);
        }
        let was_empty = state.bytes.is_empty();
        state.bytes.extend_from_slice(bytes);
        if was_empty {
            self.changed.notify_all();
        }
    }

    /// No more output will come; what is queued can still be taken.
    pub(super) fn close(&self) {
        self.state.lock().closed = true;
        self.changed.notify_all();
    }

    /// Blocks until there is output and returns it gathered into one batch.
    /// `None` once the queue is closed and drained.
    pub(super) fn next_batch(&self) -> Option<Vec<u8>> {
        let mut state = self.state.lock();
        while state.bytes.is_empty() {
            if state.closed {
                return None;
            }
            self.changed.wait(&mut state);
        }
        let deadline = Instant::now() + MAX_WAIT;
        loop {
            let seen = state.bytes.len();
            if state.closed || seen >= BATCH_BYTES || Instant::now() >= deadline {
                break;
            }
            // Sleeping instead of waiting on `changed` keeps this thread from
            // waking up for every single read of a burst.
            MutexGuard::unlocked(&mut state, || std::thread::sleep(QUIET));
            if state.bytes.len() == seen {
                break;
            }
        }
        let batch = std::mem::take(&mut state.bytes);
        self.changed.notify_all();
        Some(batch)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    #[test]
    fn reads_that_arrive_together_leave_as_one_batch() {
        let queue = OutputQueue::default();
        queue.push(b"one ");
        queue.push(b"two ");
        queue.push(b"three");
        assert_eq!(queue.next_batch().as_deref(), Some(&b"one two three"[..]));
    }

    #[test]
    fn output_after_a_batch_was_taken_starts_the_next_one() {
        let queue = OutputQueue::default();
        queue.push(b"first");
        assert_eq!(queue.next_batch().as_deref(), Some(&b"first"[..]));
        queue.push(b"second");
        assert_eq!(queue.next_batch().as_deref(), Some(&b"second"[..]));
    }

    #[test]
    fn closing_delivers_what_is_queued_and_then_ends() {
        let queue = OutputQueue::default();
        queue.push(b"tail");
        queue.close();
        assert_eq!(queue.next_batch().as_deref(), Some(&b"tail"[..]));
        assert_eq!(queue.next_batch(), None);
    }

    #[test]
    fn a_waiting_emitter_wakes_up_for_output_and_for_close() {
        let queue = Arc::new(OutputQueue::default());
        let emitter = std::thread::spawn({
            let queue = queue.clone();
            move || {
                let mut batches = Vec::new();
                while let Some(batch) = queue.next_batch() {
                    batches.push(batch);
                }
                batches
            }
        });
        std::thread::sleep(Duration::from_millis(20));
        queue.push(b"late");
        std::thread::sleep(Duration::from_millis(50));
        queue.close();
        assert_eq!(emitter.join().unwrap(), vec![b"late".to_vec()]);
    }

    #[test]
    fn a_burst_of_small_reads_keeps_its_order_in_far_fewer_batches() {
        const READS: usize = 5_000;
        let queue = Arc::new(OutputQueue::default());
        let reader = std::thread::spawn({
            let queue = queue.clone();
            move || {
                for i in 0..READS {
                    queue.push(format!("{i:06}\n").as_bytes());
                }
                queue.close();
            }
        });
        let mut batches = 0;
        let mut received = Vec::new();
        while let Some(batch) = queue.next_batch() {
            batches += 1;
            received.extend_from_slice(&batch);
        }
        reader.join().unwrap();
        let expected: String = (0..READS).map(|i| format!("{i:06}\n")).collect();
        assert_eq!(String::from_utf8(received).unwrap(), expected);
        assert!(batches < READS / 10, "{batches} batches for {READS} reads");
    }

    #[test]
    fn a_full_queue_holds_the_reader_back_until_it_is_drained() {
        let queue = Arc::new(OutputQueue::default());
        queue.push(&vec![b'x'; PENDING_LIMIT]);
        let pushed = Arc::new(AtomicBool::new(false));
        let reader = std::thread::spawn({
            let (queue, pushed) = (queue.clone(), pushed.clone());
            move || {
                queue.push(b"y");
                pushed.store(true, Ordering::SeqCst);
            }
        });
        std::thread::sleep(Duration::from_millis(50));
        assert!(!pushed.load(Ordering::SeqCst));
        assert_eq!(
            queue.next_batch().map(|batch| batch.len()),
            Some(PENDING_LIMIT)
        );
        reader.join().unwrap();
        assert_eq!(queue.next_batch().as_deref(), Some(&b"y"[..]));
    }
}
