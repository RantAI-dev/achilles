use achilles_media_codecs::{EncodeError, GroupCost, GroupQuality, SizeControl, VideoSettings};

use crate::support::{Planes, encode, settings};

fn cost(settings: &VideoSettings) -> GroupCost {
    encode(
        settings,
        &[Planes::scene(settings.width, settings.height, 0, 0)],
    )
    .cost
}

#[test]
fn the_answers_do_not_depend_on_the_order_of_the_reports() {
    let settings = settings(32, 32);
    let (cost, quality) = (cost(&settings), GroupQuality::initial(&settings));
    for order in [[0, 1, 2, 3, 4], [4, 3, 2, 1, 0], [2, 0, 4, 1, 3]] {
        let mut control = SizeControl::new(&settings).unwrap();
        let mut reported = Vec::new();
        for group in order {
            for asked in 0..12 {
                let needed = (asked + 1_usize).saturating_sub(SizeControl::LAG);
                let known = (0..needed).all(|g| reported.contains(&g));
                assert_eq!(control.quality_for(asked), Ok(known.then_some(quality)));
            }
            control.report(group, cost).unwrap();
            reported.push(group);
        }
        assert_eq!(control.quality_for(8), Ok(Some(quality)));
        assert_eq!(control.quality_for(9), Ok(None));
    }
}

#[test]
fn an_abandoned_group_ends_the_wait() {
    let settings = settings(32, 32);
    let mut control = SizeControl::new(&settings).unwrap();
    assert_eq!(control.quality_for(5), Ok(None));
    control.abandon(1);
    for group in [0, 5, usize::MAX] {
        assert_eq!(control.quality_for(group), Err(EncodeError::Failed));
    }
    assert_eq!(control.report(0, cost(&settings)), Ok(()));
    assert_eq!(control.quality_for(0), Err(EncodeError::Failed));
}

#[test]
fn a_report_counts_once_and_only_for_its_own_settings() {
    let settings = settings(32, 32);
    let mut control = SizeControl::new(&settings).unwrap();
    let cost = cost(&settings);
    assert_eq!(control.report(0, cost), Ok(()));
    assert_eq!(control.report(2, cost), Ok(()));
    assert_eq!(control.report(0, cost), Err(EncodeError::Failed));
    assert_eq!(control.report(2, cost), Err(EncodeError::Failed));
    let mut other = settings;
    other.target_bits_per_second += 1;
    let foreign = self::cost(&other);
    assert_eq!(control.report(1, foreign), Err(EncodeError::Settings));
    other.group_len = 0;
    assert_eq!(SizeControl::new(&other).err(), Some(EncodeError::Settings));
}
