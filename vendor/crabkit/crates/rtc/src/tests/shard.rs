//! The loops that [`Shard::spawn`] starts, and candidates that come by signal.

use super::*;
use crate::Shard;

/// Runs `check` beside the loops of a shard with one connection, `a` in room `r`.
fn beside_the_loops(check: impl AsyncFnOnce(Rc<RefCell<Engine>>, crate::session::Joined)) {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    tokio::task::LocalSet::new().block_on(&rt, async {
        let addr = "127.0.0.1:0".parse().unwrap();
        let (shard, sockets) = Shard::new(config(Default::default()), &[(addr, addr)]).expect("shard");
        let joined = join_with(&mut shard.engine.borrow_mut(), "r", "a", true);
        shard.spawn(sockets).expect("spawn");
        check(shard.engine.clone(), joined).await;
    });
}

/// Whether `done` comes true within a second.
async fn within_a_second(e: &Rc<RefCell<Engine>>, done: impl Fn(&Engine) -> bool) -> bool {
    for _ in 0..100 {
        if done(&e.borrow()) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

/// The timer loop sleeps until the earliest timeout it knew. An earlier one wakes it.
#[test]
fn an_earlier_timeout_wakes_the_timer_loop() {
    beside_the_loops(async |e, a| {
        let pc = e.borrow().parts[&a.pid].publisher;
        let late = Instant::now() + Duration::from_secs(60);
        e.borrow_mut().set_timer(pc, Some(late));
        // at the latest its idle sleep ends, and it sees nothing before `late`
        assert!(within_a_second(&e, |e| e.armed_deadline == Some(late)).await, "asleep until then");
        let soon = Instant::now() + Duration::from_millis(20);
        e.borrow_mut().set_timer(pc, Some(soon));
        assert!(within_a_second(&e, |e| !e.timers.contains(&(soon, pc))).await, "slept past the timeout");
    });
}

/// What only [`Engine::tick`] does is done without anybody asking.
#[test]
fn the_housekeeping_loop_runs() {
    beside_the_loops(async |e, _a| {
        let mark = ("r".to_owned(), "PA_x".to_owned());
        e.borrow_mut().simulated_speaker_off.insert(mark, Instant::now());
        assert!(within_a_second(&e, |e| e.simulated_speaker_off.is_empty()).await);
    });
}

/// A candidate that can not be read is sent back with the reason. The others are taken without a word.
#[test]
fn a_candidate_that_can_not_be_read_is_refused() {
    let candidate = "candidate:1 1 udp 2130706431 127.0.0.1 50000 typ host";
    let init = |candidate: &str| serde_json::json!({ "candidate": candidate, "sdpMid": "0" }).to_string();
    let cases = [
        (init(candidate), None),
        (init(""), None), // the end of the candidates
        ("{}".to_owned(), None),
        (candidate.to_owned(), Some("invalid candidate")),
        (r#"{"candidate":7}"#.to_owned(), Some("invalid candidate")),
    ];
    for (candidate_init, refused) in cases {
        let mut e = engine();
        let a = join_with(&mut e, "r", "a", true);
        a.signal.take_all();
        let sent = pb::TrickleRequest { candidate_init, ..Default::default() };
        e.on_signal(a.pid, pb::SignalRequest { message: Some(Req::Trickle(sent.clone())) }, Instant::now());
        let answers: Vec<_> = a.signal.take_all().into_iter().filter_map(|m| m.into_message().message).collect();
        match (refused, &answers[..]) {
            (None, []) => {}
            (Some(why), [Resp::RequestResponse(r)]) => {
                assert_eq!((r.message.as_str(), r.reason), (why, pb::request_response::Reason::UnclassifiedError as i32));
                assert_eq!(r.request, Some(pb::request_response::Request::Trickle(sent)));
            }
            _ => panic!("{sent:?}: {answers:?}"),
        }
    }
}
