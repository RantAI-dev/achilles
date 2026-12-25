//! The pings the server sends on a WebSocket.

use std::time::{Duration, Instant};

use pb::signal_response::Message as Resp;

use super::socket::Frame;
use super::*;

/// Reads until `count` pings have come. Returns how many other frames came between them.
async fn pings(client: &mut Client, count: usize) -> usize {
    let (mut pings, mut others) = (0, 0);
    while pings < count {
        match client.frame_or_ping().await {
            Frame::Ping => pings += 1,
            Frame::Binary(_) => others += 1,
            other => panic!("{other:?} after {pings} pings"),
        }
    }
    others
}

#[tokio::test]
async fn a_ping_goes_out_every_ten_seconds_also_between_other_messages() {
    let every = ShellConfig::new(Keys::from(key())).ping_interval;
    assert_eq!(every, Duration::from_secs(10));

    // The same with less patience, and with many more messages than pings.
    let every = Duration::from_millis(100);
    let server = Server::start(|config| {
        config.ping_interval = every;
        config.fresh_interval = Duration::from_millis(5);
    })
    .await;
    let start = Instant::now();
    let (mut client, _) = server.join("rina").await;
    let others = pings(&mut client, 5).await;
    assert!(start.elapsed() >= every * 5, "{:?}", start.elapsed());
    assert!(others > 5, "{others}");
    server.finish().await;
}

#[tokio::test]
async fn a_client_that_answers_no_ping_stays() {
    let server = Server::start(|config| config.ping_interval = Duration::from_millis(10)).await;
    let (mut client, _) = server.join("rina").await;
    pings(&mut client, 50).await;
    client.send(ping()).await;
    while !matches!(client.message().await, Resp::PongResp(_)) {}
    assert_eq!(server.serving.stats().joined, 1);
    server.finish().await;
}
