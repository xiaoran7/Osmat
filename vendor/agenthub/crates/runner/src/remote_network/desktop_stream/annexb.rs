//! Minimal H.264 Annex B helpers: WebCodecs needs SPS/PPS in front of every
//! keyframe and the exact profile/level string from the SPS.

const NAL_IDR: u8 = 5;
const NAL_SPS: u8 = 7;
const NAL_PPS: u8 = 8;

/// Yields each NAL unit without its start code.
pub(crate) fn nal_units(data: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        if data[i..i + 3] == [0, 0, 1] {
            starts.push(i);
            i += 3;
        } else {
            i += 1;
        }
    }
    starts
        .iter()
        .enumerate()
        .map(|(n, &start)| {
            let end = starts.get(n + 1).copied().unwrap_or(data.len());
            let unit = &data[start + 3..end];
            let trailing = unit.iter().rev().take_while(|b| **b == 0).count();
            &unit[..unit.len() - trailing]
        })
        .filter(|unit| !unit.is_empty())
        .collect()
}

#[derive(Default)]
pub(crate) struct ParameterSets {
    sps: Vec<u8>,
    pps: Vec<u8>,
}

impl ParameterSets {
    /// Remembers parameter sets, reports whether `data` holds a keyframe, and
    /// makes keyframes self-contained.
    pub(crate) fn absorb(&mut self, data: &mut Vec<u8>) -> bool {
        let (mut idr, mut has_sps) = (false, false);
        for unit in nal_units(data) {
            match unit[0] & 0x1f {
                NAL_IDR => idr = true,
                NAL_SPS => {
                    has_sps = true;
                    self.sps = unit.to_vec();
                }
                NAL_PPS => self.pps = unit.to_vec(),
                _ => {}
            }
        }
        if idr && !has_sps {
            let mut full = Vec::with_capacity(data.len() + self.sps.len() + self.pps.len() + 8);
            for set in [&self.sps, &self.pps] {
                full.extend_from_slice(&[0, 0, 0, 1]);
                full.extend_from_slice(set);
            }
            full.append(data);
            *data = full;
        }
        idr
    }

    pub(crate) fn codec(&self) -> Option<String> {
        match self.sps[..] {
            [_, profile, constraints, level, ..] => {
                Some(format!("avc1.{profile:02x}{constraints:02x}{level:02x}"))
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPS: &[u8] = &[0x67, 0x42, 0xc0, 0x2a, 0xaa];
    const PPS: &[u8] = &[0x68, 0xce, 0x3c];

    fn stream(units: &[&[u8]]) -> Vec<u8> {
        units
            .iter()
            .flat_map(|unit| [&[0, 0, 0, 1], *unit].concat())
            .collect()
    }

    #[test]
    fn splits_units_with_mixed_start_codes() {
        let data = [0, 0, 0, 1, 0x67, 1, 0, 0, 1, 0x68, 2];
        assert_eq!(nal_units(&data), [&[0x67, 1][..], &[0x68, 2]]);
    }

    #[test]
    fn keyframes_always_carry_parameter_sets() {
        let mut sets = ParameterSets::default();
        let mut first = stream(&[SPS, PPS, &[0x65, 9]]);
        let original = first.clone();
        assert!(sets.absorb(&mut first));
        assert_eq!(first, original);
        assert_eq!(sets.codec().as_deref(), Some("avc1.42c02a"));

        let mut bare = stream(&[&[0x65, 7]]);
        assert!(sets.absorb(&mut bare));
        assert_eq!(bare, stream(&[SPS, PPS, &[0x65, 7]]));

        let mut delta = stream(&[&[0x41, 7]]);
        assert!(!sets.absorb(&mut delta));
        assert_eq!(delta, stream(&[&[0x41, 7]]));
    }
}
