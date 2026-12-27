//! The limits and times of ICE over TCP. The connections are pipes in memory, and the clock is
//! one the test turns, so thirty seconds take no time.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

use std::cell::Cell;
use std::collections::VecDeque;
use std::io;
use std::net::SocketAddr;
use std::rc::Rc;
use std::time::Duration;

use crabkit_rtc::queue::LocalQueue;
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::task::{JoinHandle, LocalSet};
use tokio::time::{Instant, sleep};

use super::connection::{self, FIRST_FRAME, FIRST_FRAME_MAX, IDLE, WRITE_STALL};
use super::frames::FrameReader;
use super::registry::{Connection, Refusal, Registry};
use super::{ACCEPT_PAUSE, Accept, listen};
use crate::config::IceTcpConfig;
use crate::tests::{binding_request, framed, known_ufrag, quiet_config, stun};

/// The address in the candidate.
const LOCAL: &str = "198.51.100.7:7881";
const MOMENT: Duration = Duration::from_millis(1);

fn addr(text: &str) -> SocketAddr {
    text.parse().unwrap()
}

struct Bench {
    registry: Rc<Registry>,
    /// A username fragment the engine knows.
    ufrag: String,
}

fn bench(max_connections: usize, max_connections_per_address: usize) -> Bench {
    let engine = crate::tests::engine(&quiet_config());
    let ufrag = known_ufrag(&engine, "maya");
    let limits = IceTcpConfig {
        listen: Vec::new(),
        max_connections,
        max_connections_per_address,
    };
    Bench {
        registry: Registry::new(engine, &limits),
        ufrag,
    }
}

impl Bench {
    fn roomy() -> Self {
        bench(1024, 256)
    }

    fn admit(&self, remote: &str) -> Result<Connection, Refusal> {
        self.registry.admit(addr(LOCAL), addr(remote))
    }

    /// A connection from `remote`, served as the listener serves it.
    fn connect(&self, remote: &str) -> (DuplexStream, JoinHandle<()>) {
        let (client, server) = tokio::io::duplex(4096);
        let connection = self.admit(remote).unwrap();
        (
            client,
            tokio::task::spawn_local(connection::serve(server, connection)),
        )
    }

    /// A connection whose first frame the engine took.
    async fn accepted(&self, remote: &str) -> (DuplexStream, JoinHandle<()>) {
        let (mut client, task) = self.connect(remote);
        client
            .write_all(&framed(&binding_request(&self.ufrag)))
            .await
            .unwrap();
        settle().await;
        assert!(!task.is_finished());
        (client, task)
    }

    /// A connection the engine has, with the queue the engine fills for it. `pipe` is how many
    /// bytes fit between the two ends.
    fn carried(
        &self,
        remote: &str,
        pipe: usize,
    ) -> (DuplexStream, LocalQueue<Vec<u8>>, JoinHandle<()>) {
        let (client, server) = tokio::io::duplex(pipe);
        let mut connection = self.admit(remote).unwrap();
        let queue = connection.hand_to_engine();
        let task = tokio::task::spawn_local({
            let queue = queue.clone();
            async move {
                let (mut reading, mut writing) = tokio::io::split(server);
                let mut frames = FrameReader::default();
                connection::carry(&mut reading, &mut writing, &mut frames, &connection, &queue)
                    .await;
            }
        });
        (client, queue, task)
    }
}

/// Lets every task that can run do so. No time passes.
async fn settle() {
    for _ in 0..16 {
        tokio::task::yield_now().await;
    }
}

/// Runs a test where the tasks of the engine thread would run.
async fn on_the_engine_thread<T>(test: impl Future<Output = T>) -> T {
    LocalSet::new().run_until(test).await
}

/// Whether the other end closed the stream, without having written anything.
async fn closed_without_an_answer(client: &mut DuplexStream) -> bool {
    client.read(&mut [0; 8]).await.unwrap() == 0
}

#[tokio::test(start_paused = true)]
async fn a_connection_without_a_first_frame_is_closed_after_five_seconds() {
    on_the_engine_thread(async {
        let bench = Bench::roomy();
        // One sends nothing, one only frames of length 0, one a frame that never ends.
        let (_silent, silent_task) = bench.connect("192.0.2.10:40001");
        let (mut empty, empty_task) = bench.connect("192.0.2.10:40002");
        let (mut half, half_task) = bench.connect("192.0.2.10:40003");
        let tasks = [silent_task, empty_task, half_task];
        let started = Instant::now();
        let request = framed(&binding_request(&bench.ufrag));
        half.write_all(&request[..request.len() - 1]).await.unwrap();
        for _ in 0..4 {
            empty.write_all(&[0, 0]).await.unwrap();
            sleep(Duration::from_secs(1)).await;
        }

        sleep(FIRST_FRAME - started.elapsed() - MOMENT).await;
        settle().await;
        assert!(
            tasks.iter().all(|task| !task.is_finished()),
            "open until the time is up"
        );
        assert_eq!(bench.registry.open_count(), 3);

        sleep(MOMENT * 2).await;
        settle().await;
        assert!(
            tasks.iter().all(JoinHandle::is_finished),
            "closed when it is"
        );
        assert_eq!(bench.registry.open_count(), 0);
        assert_eq!(
            bench.registry.counts(),
            (0, 0, 0),
            "the engine never heard of them"
        );
        assert!(closed_without_an_answer(&mut empty).await);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn the_first_frame_must_be_a_binding_request_for_a_known_fragment() {
    on_the_engine_thread(async {
        let bench = Bench::roomy();
        let started = Instant::now();
        let too_long = u16::try_from(FIRST_FRAME_MAX + 1)
            .unwrap()
            .to_be_bytes()
            .to_vec();
        let refused = [
            ("a fragment nobody has", framed(&binding_request("Zq9d"))),
            (
                "an answer, not a request",
                framed(&stun(&[0x01, 0x01], &bench.ufrag)),
            ),
            ("media", framed(&[0x80; 60])),
            // Only its length is sent: the rest is not waited for.
            ("a frame longer than any request", too_long),
        ];
        for (number, (what, bytes)) in refused.into_iter().enumerate() {
            let (mut client, task) = bench.connect(&format!("192.0.2.10:{}", 40001 + number));
            client.write_all(&bytes).await.unwrap();
            settle().await;
            assert!(task.is_finished(), "{what}");
            assert!(closed_without_an_answer(&mut client).await, "{what}");
        }
        assert_eq!(
            bench.registry.counts(),
            (0, 0, 0),
            "the engine never heard of them"
        );
        assert_eq!(bench.registry.open_count(), 0);
        assert_eq!(
            started.elapsed(),
            Duration::ZERO,
            "refused at once, not after a wait"
        );

        let (client, task) = bench.accepted("192.0.2.10:40009").await;
        assert_eq!(bench.registry.counts(), (1, 0, 0));
        drop(client);
        settle().await;
        assert!(task.is_finished());
        assert_eq!(bench.registry.counts(), (1, 1, 0));
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_connection_without_packets_is_closed_after_thirty_seconds() {
    on_the_engine_thread(async {
        let bench = Bench::roomy();
        let packet = framed(&binding_request(&bench.ufrag));
        let (mut client, task) = bench.accepted("192.0.2.10:40001").await;
        // A packet every twenty seconds keeps it open for as long as they come.
        for _ in 0..3 {
            sleep(Duration::from_secs(20)).await;
            client.write_all(&packet).await.unwrap();
            settle().await;
            assert!(!task.is_finished());
        }
        // Frames of length 0 and the start of a frame are no packets.
        let last_packet = Instant::now();
        for _ in 0..2 {
            sleep(Duration::from_secs(10)).await;
            client.write_all(&[0, 0]).await.unwrap();
        }
        client.write_all(&packet[..packet.len() - 1]).await.unwrap();

        sleep(IDLE - last_packet.elapsed() - MOMENT).await;
        settle().await;
        assert!(!task.is_finished(), "open until the time is up");
        assert_eq!(bench.registry.counts(), (1, 0, 0));

        sleep(MOMENT * 2).await;
        settle().await;
        assert!(task.is_finished(), "closed when it is");
        assert_eq!(bench.registry.counts(), (1, 1, 0), "and the engine is told");
        assert_eq!(bench.registry.open_count(), 0);
    })
    .await;
}

/// The engine sends to two peers. One stops reading. It is closed, what was kept for it has a
/// limit, and the other one gets everything.
#[tokio::test(start_paused = true)]
async fn a_peer_that_stops_reading_is_closed_after_ten_seconds_and_the_next_one_goes_on() {
    on_the_engine_thread(async {
        let bench = Bench::roomy();
        let (mut stuck, stuck_queue, stuck_task) = bench.carried("192.0.2.10:40001", 64);
        let (mut fine, fine_queue, fine_task) = bench.carried("192.0.2.11:40001", 64);

        // 6 MiB for the one that does not read, in three parts.
        let frame = framed(&[0x90; 1022]);
        let mut kept = 0;
        for _ in 0..3 {
            for _ in 0..2048 {
                if stuck_queue.push(frame.clone()) {
                    kept += frame.len();
                }
            }
            settle().await;
        }
        assert!(kept > 0, "something waits for the peer");
        assert!(kept <= IceTcpConfig::WORST_CASE_BYTES, "{kept} bytes kept");

        let mut hears = async |number: u8| {
            assert!(fine_queue.push(framed(&[number; 300])));
            let mut frame = [0; 302];
            fine.read_exact(&mut frame).await.unwrap();
            assert_eq!(frame.to_vec(), framed(&[number; 300]));
        };
        hears(1).await;

        sleep(WRITE_STALL - MOMENT).await;
        settle().await;
        assert!(!stuck_task.is_finished(), "open until the time is up");
        // One byte the peer takes starts the time anew.
        stuck.read_exact(&mut [0; 1]).await.unwrap();
        settle().await;
        sleep(WRITE_STALL - MOMENT).await;
        settle().await;
        assert!(!stuck_task.is_finished(), "progress counts");
        hears(2).await;

        sleep(MOMENT * 2).await;
        settle().await;
        assert!(
            stuck_task.is_finished(),
            "closed when nothing moved for ten seconds"
        );
        assert!(stuck_queue.is_closed(), "the engine sends it nothing more");
        assert_eq!(bench.registry.counts(), (2, 1, 0));
        assert_eq!(bench.registry.open_count(), 1);
        hears(3).await;
        assert!(!fine_task.is_finished());
    })
    .await;
}

#[test]
fn one_address_gets_its_share_and_no_more() {
    let bench = bench(1024, 2);
    let first = bench.admit("192.0.2.10:40001").unwrap();
    let _second = bench.admit("192.0.2.10:40002").unwrap();
    assert_eq!(
        bench.admit("192.0.2.10:40003").err(),
        Some(Refusal::Address)
    );
    // The same peer, seen through a socket that listens on both families.
    assert_eq!(
        bench.admit("[::ffff:192.0.2.10]:40004").err(),
        Some(Refusal::Address)
    );
    let _other = bench.admit("192.0.2.11:40001").unwrap();
    assert_eq!(bench.registry.open_count(), 3, "a refusal closes nothing");
    assert_eq!(bench.registry.counts(), (0, 0, 2));

    drop(first);
    let _third = bench.admit("192.0.2.10:40003").unwrap();
}

#[test]
fn ipv6_counts_by_its_first_64_bits() {
    let bench = bench(1024, 2);
    let _first = bench.admit("[2001:db8:1:2::1]:40001").unwrap();
    let _second = bench
        .admit("[2001:db8:1:2:aaaa:bbbb:cccc:1]:40001")
        .unwrap();
    assert_eq!(
        bench.admit("[2001:db8:1:2:ffff::9]:40001").err(),
        Some(Refusal::Address)
    );
    let _next_network = bench.admit("[2001:db8:1:3::1]:40001").unwrap();
}

#[test]
fn at_the_total_limit_new_connections_are_refused_and_open_ones_stay() {
    let bench = bench(3, 256);
    let mut open: Vec<Connection> = (10..13)
        .map(|host| bench.admit(&format!("192.0.2.{host}:40001")).unwrap())
        .collect();
    let queues: Vec<_> = open.iter_mut().map(Connection::hand_to_engine).collect();
    assert_eq!(bench.admit("192.0.2.99:40001").err(), Some(Refusal::Total));
    assert_eq!(bench.registry.open_count(), 3);
    assert!(
        queues.iter().all(|queue| !queue.is_closed()),
        "the open ones stay"
    );
    assert_eq!(bench.registry.counts(), (3, 0, 1));

    open.pop();
    assert!(queues[2].is_closed());
    let _next = bench.admit("192.0.2.99:40001").unwrap();
}

#[test]
fn a_second_connection_for_an_open_pair_is_refused() {
    let bench = Bench::roomy();
    let mut first = bench.admit("192.0.2.10:40001").unwrap();
    let queue = first.hand_to_engine();
    assert_eq!(
        bench.admit("192.0.2.10:40001").err(),
        Some(Refusal::SamePair)
    );
    assert!(
        !queue.is_closed(),
        "the first one still has the engine's queue"
    );
    assert_eq!(bench.registry.counts(), (1, 0, 1));

    drop(first);
    assert!(queue.is_closed(), "the engine is told when it ends");
    assert_eq!(bench.registry.counts(), (1, 1, 1));
    let _again = bench.admit("192.0.2.10:40001").unwrap();
}

#[tokio::test(start_paused = true)]
async fn every_connection_the_engine_got_is_taken_back_however_its_task_ends() {
    let bench = Bench::roomy();
    let tasks = LocalSet::new();
    let still_open = tasks
        .run_until(async {
            let (closing, _) = bench.accepted("192.0.2.10:40001").await;
            let (aborted, aborted_task) = bench.accepted("192.0.2.10:40002").await;
            let left = bench.accepted("192.0.2.10:40003").await;
            // One the engine never got.
            let unknown = bench.connect("192.0.2.10:40004");
            assert_eq!(bench.registry.counts(), (3, 0, 0));
            assert_eq!(bench.registry.open_count(), 4);

            drop(closing);
            aborted_task.abort();
            settle().await;
            assert_eq!(bench.registry.counts(), (3, 2, 0));
            assert_eq!(bench.registry.open_count(), 2);
            (aborted, left, unknown)
        })
        .await;
    // The engine thread ends while two tasks still run.
    drop(tasks);
    assert_eq!(bench.registry.counts(), (3, 3, 0));
    assert_eq!(bench.registry.open_count(), 0);
    drop(still_open);
}

/// Hands out what a test put into it, the way a listening socket hands out connections.
struct Door {
    arrivals: VecDeque<io::Result<(DuplexStream, SocketAddr)>>,
    /// What `accept` does once the arrivals are through: fail every time, or wait for ever.
    then_fails: bool,
    calls: Rc<Cell<usize>>,
}

impl Accept for Door {
    type Stream = DuplexStream;

    async fn accept(&mut self) -> io::Result<(DuplexStream, SocketAddr)> {
        self.calls.set(self.calls.get() + 1);
        // A listener that tries again without a pause never lets the test's clock move.
        assert!(self.calls.get() < 1000, "accept is called in a tight loop");
        match self.arrivals.pop_front() {
            Some(arrival) => arrival,
            // EMFILE on Linux: the process has no file descriptor left.
            None if self.then_fails => Err(io::Error::from_raw_os_error(24)),
            None => std::future::pending().await,
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_failing_accept_waits_before_the_next_try() {
    on_the_engine_thread(async {
        let bench = Bench::roomy();
        let calls = Rc::new(Cell::new(0));
        let door = Door {
            arrivals: VecDeque::new(),
            then_fails: true,
            calls: calls.clone(),
        };
        let listener = tokio::task::spawn_local(listen(door, addr(LOCAL), bench.registry.clone()));
        sleep(ACCEPT_PAUSE * 10 - MOMENT).await;
        assert!(!listener.is_finished());
        assert_eq!(calls.get(), 10, "one try at once and one after each pause");
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn the_listener_goes_on_after_a_broken_connection_and_refuses_by_closing() {
    on_the_engine_thread(async {
        let bench = bench(1024, 1);
        let (mut first, first_server) = tokio::io::duplex(4096);
        let (mut second, second_server) = tokio::io::duplex(4096);
        let door = Door {
            arrivals: VecDeque::from([
                Err(io::ErrorKind::ConnectionAborted.into()),
                Err(io::ErrorKind::ConnectionReset.into()),
                // The same peer twice, once as a socket for both families shows it.
                Ok((first_server, addr("[::ffff:192.0.2.10]:40001"))),
                Ok((second_server, addr("192.0.2.10:40002"))),
            ]),
            then_fails: false,
            calls: Rc::default(),
        };
        let started = Instant::now();
        let listener = tokio::task::spawn_local(listen(door, addr(LOCAL), bench.registry.clone()));
        settle().await;
        assert!(
            closed_without_an_answer(&mut second).await,
            "past the limit of its address"
        );
        assert_eq!(bench.registry.open_count(), 1);
        assert_eq!(bench.registry.counts(), (0, 0, 1));

        first
            .write_all(&framed(&binding_request(&bench.ufrag)))
            .await
            .unwrap();
        settle().await;
        assert_eq!(
            bench.registry.counts(),
            (1, 0, 1),
            "the first one is served"
        );
        assert_eq!(
            started.elapsed(),
            Duration::ZERO,
            "no pause for an error of one connection"
        );
        assert!(!listener.is_finished());
    })
    .await;
}
