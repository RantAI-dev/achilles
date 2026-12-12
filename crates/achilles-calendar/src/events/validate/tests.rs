use super::*;

fn fields(err: ContactsError) -> Vec<String> {
    match err {
        ContactsError::Invalid(list) => {
            let mut f: Vec<String> = list.into_iter().map(|e| e.field).collect();
            f.sort();
            f
        }
        other => panic!("expected Invalid, got {other:?}"),
    }
}

#[test]
fn validates_defaults_and_ignores_single_organizer_in_attendees() {
    let org = Uuid::now_v7();
    let guest = Uuid::now_v7();
    let valid = validate_create_event(
        org,
        &CreateEvent {
            title: "  Planning  ".to_owned(),
            attendee_ids: Some(vec![org.to_string(), guest.to_string()]),
            start_local: Some("2026-12-14T09:00:00".to_owned()),
            time_zone: Some("Asia/Jakarta".to_owned()),
            duration_minutes: Some(30),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(valid.title, "Planning");
    assert_eq!(valid.layer, "personal");
    assert_eq!(valid.kind, "event");
    assert_eq!(valid.show_as, "busy");
    assert_eq!(valid.attendee_ids, vec![guest]);

    let dup = validate_create_event(
        org,
        &CreateEvent {
            title: "Dup".to_owned(),
            attendee_ids: Some(vec![org.to_string(), org.to_string()]),
            start_local: Some("2026-12-14T09:00:00".to_owned()),
            time_zone: Some("Asia/Jakarta".to_owned()),
            duration_minutes: Some(30),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(fields(dup), ["/attendeeIds/1"]);
}

#[test]
fn patch_mode_switch_clears_old_mode_and_requires_new_mode() {
    let org = Uuid::now_v7();
    let existing = ExistingEventValues {
        title: "Sync".to_owned(),
        layer: "team".to_owned(),
        team_id: Some(Uuid::now_v7()),
        kind: "event".to_owned(),
        show_as: "busy".to_owned(),
        visibility: "default".to_owned(),
        description: String::new(),
        location: String::new(),
        color: "blue".to_owned(),
        room_id: None,
        agenda_doc_id: None,
        conference: None,
        attendee_ids: Vec::new(),
        is_all_day: false,
        start_local: Some("2026-12-14T09:00:00".to_owned()),
        time_zone: Some("Asia/Jakarta".to_owned()),
        duration_minutes: Some(30),
        start_on: None,
        end_on: None,
        reminder_minutes: None,
    };

    let missing_dates = validate_patch_event(
        org,
        &existing,
        &UpdateEvent {
            is_all_day: Some(Some(true)),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(fields(missing_dates), ["/endOn", "/startOn"]);

    let switched = validate_patch_event(
        org,
        &existing,
        &UpdateEvent {
            layer: Some(Some("personal".to_owned())),
            kind: Some(Some("ooo".to_owned())),
            is_all_day: Some(Some(true)),
            start_on: Some(Some("2026-12-21".to_owned())),
            end_on: Some(Some("2026-12-22".to_owned())),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(switched.layer, "personal");
    assert_eq!(switched.team_id, None);
    assert_eq!(switched.kind, "ooo");
    assert_eq!(switched.show_as, "ooo");
    assert!(switched.is_all_day);
}
