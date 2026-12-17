use super::*;

#[test]
fn preserves_measured_time_and_answer_turn_across_remote_projection() {
    let project = |kind: &str, params: Value| {
        let event = serde_json::from_value(json!({
            "event_id":"event","host_generation":"generation","kind":kind,"raw":{"params":params}
        }))
        .unwrap();
        projected_event_raw(&event).unwrap()["params"].clone()
    };
    let history = project(
        "history/snapshot",
        json!({"items":[
            {"role":"assistant","kind":"message","content":"ok","duration_ms":87626,
             "turn_id":"00000001-0000-4000-8000-000000000001","phase":"final_answer"},
            {"role":"user","kind":"message","content":"next","phase":"unknown","turn_id":"../private"}
        ]}),
    );
    assert_eq!(history["items"][0]["duration_ms"], 87626);
    assert_eq!(history["items"][0]["phase"], "final_answer");
    assert_eq!(
        history["items"][0]["turn_id"],
        "00000001-0000-4000-8000-000000000001"
    );
    assert!(history["items"][1].get("turn_id").is_none());
    assert!(history["items"][1].get("phase").is_none());
    assert!(history["items"][1].get("duration_ms").is_none());
    let answer = project(
        "item/completed",
        json!({
            "turnId":"second", "item":{"type":"agentMessage","id":"answer","text":"ok","phase":"commentary"}
        }),
    );
    assert_eq!(answer["turnId"], "second");
    assert_eq!(answer["item"]["phase"], "commentary");
    let done = project(
        "turn/completed",
        json!({"turn":{"id":"second","durationMs":3553}}),
    );
    assert_eq!(done["turn"]["durationMs"], 3553);
}
