// Author: Tanner
// Osmat — Shared Bounded UIA BFS Tree Walker with Fail-Closed PID Gate

use crate::safety_gate::get_self_pid_and_integrity_cached;
use crate::uia_pid_gate::UiaPidGate;
use crate::uia_session::with_thread_uia;
use std::collections::{HashMap, VecDeque};
use std::ops::ControlFlow;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Accessibility::{IUIAutomationElement, UIA_E_ELEMENTNOTAVAILABLE};

enum NodeGateOutcome {
    Allow,
    SkipUnavailable,
    Block(String),
}

fn walk_bfs_tree<Node, T, FFirst, FNext, FVerify, FVisit>(
    root: Node,
    cap: usize,
    mut first_child: FFirst,
    mut next_sibling: FNext,
    mut verify_node: FVerify,
    mut visit: FVisit,
) -> Result<Option<T>, String>
where
    Node: Clone,
    FFirst: FnMut(&Node) -> Option<Node>,
    FNext: FnMut(&Node) -> Option<Node>,
    FVerify: FnMut(&Node) -> NodeGateOutcome,
    FVisit: FnMut(&Node, String) -> Result<ControlFlow<T, ()>, String>,
{
    let mut visited = 0usize;
    let mut queue: VecDeque<Node> = VecDeque::with_capacity(cap.min(64) + 1);
    queue.push_back(root);

    while let Some(parent) = queue.pop_front() {
        if visited >= cap {
            break;
        }
        let Some(mut child) = first_child(&parent) else {
            continue;
        };
        loop {
            match verify_node(&child) {
                NodeGateOutcome::Allow => {}
                NodeGateOutcome::SkipUnavailable => match next_sibling(&child) {
                    Some(next) => {
                        child = next;
                        continue;
                    }
                    None => break,
                },
                NodeGateOutcome::Block(err) => return Err(err),
            }

            visited += 1;
            let ref_id = format!("@e{visited}");
            if let ControlFlow::Break(found) = visit(&child, ref_id)? {
                return Ok(Some(found));
            }

            if visited >= cap {
                break;
            }
            if queue.len() < cap {
                queue.push_back(child.clone());
            }
            match next_sibling(&child) {
                Some(next) => child = next,
                None => break,
            }
        }
    }
    Ok(None)
}

pub(crate) fn walk_safe_uia_tree<T, F>(
    hwnd: HWND,
    cap: usize,
    self_set_pids: &[u32],
    exe_by_pid: &HashMap<u32, String>,
    visit: F,
) -> Result<Option<T>, String>
where
    F: FnMut(&IUIAutomationElement, String) -> Result<ControlFlow<T, ()>, String>,
{
    let (_, self_rid) = get_self_pid_and_integrity_cached();
    with_thread_uia(|session| unsafe {
        let (uia, walker, cache_req) = session.refs();
        let mut pid_gate = UiaPidGate::new(self_set_pids, exe_by_pid, self_rid);

        let root = uia
            .ElementFromHandleBuildCache(hwnd, cache_req)
            .map_err(|e| format!("ElementFromHandleBuildCache failed: {e}"))?;
        pid_gate.verify_elem_pid(root.CachedProcessId())?;

        // Bounded BFS with single-IPC CacheRequest per element: stops immediately at `cap`
        // instead of traversing thousands of descendants via uncached `FindAll(TreeScope_Descendants)`.
        walk_bfs_tree(
            root,
            cap,
            |parent| {
                walker
                    .GetFirstChildElementBuildCache(parent, cache_req)
                    .ok()
            },
            |sibling| {
                walker
                    .GetNextSiblingElementBuildCache(sibling, cache_req)
                    .ok()
            },
            |child| {
                let child_pid_res = child.CachedProcessId();
                if let Err(ref e) = child_pid_res {
                    if e.code().0 == UIA_E_ELEMENTNOTAVAILABLE as i32 {
                        return NodeGateOutcome::SkipUnavailable;
                    }
                }
                match pid_gate.verify_elem_pid(child_pid_res) {
                    Ok(()) => NodeGateOutcome::Allow,
                    Err(err) => NodeGateOutcome::Block(err),
                }
            },
            visit,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MockTree {
        children: HashMap<usize, Vec<usize>>,
    }

    impl MockTree {
        fn new(edges: &[(usize, &[usize])]) -> Self {
            let mut children = HashMap::new();
            for &(parent, kids) in edges {
                children.insert(parent, kids.to_vec());
            }
            Self { children }
        }

        fn first_child(&self, parent: &usize) -> Option<usize> {
            self.children
                .get(parent)
                .and_then(|kids| kids.first().copied())
        }

        fn next_sibling(&self, node: &usize) -> Option<usize> {
            for kids in self.children.values() {
                if let Some(pos) = kids.iter().position(|id| id == node) {
                    return kids.get(pos + 1).copied();
                }
            }
            None
        }
    }

    #[test]
    fn bfs_order_and_one_based_ref_ids() {
        let tree = MockTree::new(&[(0, &[1, 2]), (1, &[3, 4]), (2, &[5])]);
        let mut seen = Vec::new();
        let res = walk_bfs_tree(
            0usize,
            10,
            |p| tree.first_child(p),
            |s| tree.next_sibling(s),
            |_| NodeGateOutcome::Allow,
            |&node, ref_id| {
                seen.push((node, ref_id));
                Ok(ControlFlow::<(), ()>::Continue(()))
            },
        );
        assert_eq!(res, Ok(None));
        assert_eq!(
            seen,
            vec![
                (1, "@e1".to_string()),
                (2, "@e2".to_string()),
                (3, "@e3".to_string()),
                (4, "@e4".to_string()),
                (5, "@e5".to_string()),
            ]
        );
    }

    #[test]
    fn skips_unavailable_siblings_without_consuming_ref_id_or_enqueuing_descendants() {
        let tree = MockTree::new(&[(0, &[1, 2, 3]), (2, &[20, 21]), (3, &[30])]);
        let mut seen = Vec::new();
        let res = walk_bfs_tree(
            0usize,
            10,
            |p| tree.first_child(p),
            |s| tree.next_sibling(s),
            |&node| {
                if node == 2 {
                    NodeGateOutcome::SkipUnavailable
                } else {
                    NodeGateOutcome::Allow
                }
            },
            |&node, ref_id| {
                seen.push((node, ref_id));
                Ok(ControlFlow::<(), ()>::Continue(()))
            },
        );
        assert_eq!(res, Ok(None));
        assert_eq!(
            seen,
            vec![
                (1, "@e1".to_string()),
                (3, "@e2".to_string()),
                (30, "@e3".to_string()),
            ]
        );
    }

    #[test]
    fn stops_early_on_control_flow_break_and_propagates_visitor_error() {
        let tree = MockTree::new(&[(0, &[1, 2, 3]), (1, &[10])]);
        let mut visited_break = Vec::new();
        let found = walk_bfs_tree(
            0usize,
            10,
            |p| tree.first_child(p),
            |s| tree.next_sibling(s),
            |_| NodeGateOutcome::Allow,
            |&node, ref_id| {
                visited_break.push(node);
                if node == 2 {
                    Ok(ControlFlow::Break((node, ref_id)))
                } else {
                    Ok(ControlFlow::Continue(()))
                }
            },
        );
        assert_eq!(found, Ok(Some((2, "@e2".to_string()))));
        assert_eq!(visited_break, vec![1, 2]);

        let mut visited_err = Vec::new();
        let blocked: Result<Option<usize>, String> = walk_bfs_tree(
            0usize,
            10,
            |p| tree.first_child(p),
            |s| tree.next_sibling(s),
            |_| NodeGateOutcome::Allow,
            |&node, _| {
                visited_err.push(node);
                if node == 2 {
                    Err("BLOCKED_PASSWORD_FIELD".to_string())
                } else {
                    Ok(ControlFlow::Continue(()))
                }
            },
        );
        assert_eq!(blocked, Err("BLOCKED_PASSWORD_FIELD".to_string()));
        assert_eq!(visited_err, vec![1, 2]);
    }

    #[test]
    fn fails_closed_immediately_on_pid_gate_block() {
        let tree = MockTree::new(&[(0, &[1, 2, 3])]);
        let mut seen = Vec::new();
        let res = walk_bfs_tree(
            0usize,
            10,
            |p| tree.first_child(p),
            |s| tree.next_sibling(s),
            |&node| {
                if node == 2 {
                    NodeGateOutcome::Block("Gate4_BlockedKeePassXC".to_string())
                } else {
                    NodeGateOutcome::Allow
                }
            },
            |&node, ref_id| {
                seen.push((node, ref_id));
                Ok(ControlFlow::<(), ()>::Continue(()))
            },
        );
        assert_eq!(res, Err("Gate4_BlockedKeePassXC".to_string()));
        assert_eq!(seen, vec![(1, "@e1".to_string())]);
    }

    #[test]
    fn enforces_cap_on_visited_count_and_handles_zero_cap() {
        let tree = MockTree::new(&[(0, &[1, 2, 3, 4]), (1, &[10, 11])]);
        let mut seen = Vec::new();
        let res = walk_bfs_tree(
            0usize,
            3,
            |p| tree.first_child(p),
            |s| tree.next_sibling(s),
            |_| NodeGateOutcome::Allow,
            |&node, ref_id| {
                seen.push((node, ref_id));
                Ok(ControlFlow::<(), ()>::Continue(()))
            },
        );
        assert_eq!(res, Ok(None));
        assert_eq!(
            seen,
            vec![
                (1, "@e1".to_string()),
                (2, "@e2".to_string()),
                (3, "@e3".to_string()),
            ]
        );

        let mut seen_zero = Vec::new();
        let res_zero = walk_bfs_tree(
            0usize,
            0,
            |p| tree.first_child(p),
            |s| tree.next_sibling(s),
            |_| NodeGateOutcome::Allow,
            |&node, ref_id| {
                seen_zero.push((node, ref_id));
                Ok(ControlFlow::<(), ()>::Continue(()))
            },
        );
        assert_eq!(res_zero, Ok(None));
        assert!(seen_zero.is_empty());
    }
}
