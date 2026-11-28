use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SurfaceKind {
    Floor,
    Window,
    Icon,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Surface {
    pub id: String,
    pub kind: SurfaceKind,
    pub left: i32,
    pub right: i32,
    pub y: i32,
    pub title: String,
    #[serde(skip)]
    pub monitor_top: i32,
    #[serde(skip)]
    pub origin_left: i32,
    #[serde(skip)]
    pub spans: Vec<(i32, i32)>,
}

impl Surface {
    pub fn floor(id: String, left: i32, right: i32, y: i32, top: i32) -> Self {
        Self {
            id,
            kind: SurfaceKind::Floor,
            left,
            right,
            y,
            title: "桌面底部".into(),
            monitor_top: top,
            origin_left: left,
            spans: vec![(left, right)],
        }
    }

    pub fn window(id: String, left: i32, right: i32, y: i32, title: String) -> Self {
        Self {
            id,
            kind: SurfaceKind::Window,
            left,
            right,
            y,
            title,
            monitor_top: i32::MIN,
            origin_left: left,
            spans: vec![(left, right)],
        }
    }

    fn contains(&self, x: f64) -> bool {
        self.spans
            .iter()
            .any(|(left, right)| x >= f64::from(*left) && x < f64::from(*right))
    }

    fn closest(&self, x: f64) -> Option<f64> {
        self.spans
            .iter()
            .filter_map(|&(left, right)| {
                let width = right - left;
                if width < 12 {
                    return None;
                }
                let margin = (width / 4).min(if self.kind == SurfaceKind::Floor {
                    112
                } else {
                    24
                });
                Some(x.clamp(f64::from(left + margin), f64::from(right - margin - 1)))
            })
            .min_by(|a, b| (x - *a).abs().total_cmp(&(x - *b).abs()))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Idle,
    Observe,
    Sit,
    Rise,
    Walk,
    Jump,
    Climb,
    Fall,
    Stumble,
    Drag,
    Portal,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Walk,
    Jump,
    Climb,
    Portal,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Arrived,
    Replanned,
    Blocked,
    TargetLost,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct ActionResult {
    pub id: u32,
    pub ok: bool,
    pub outcome: Outcome,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct MotionEvent {
    pub phase: Phase,
    pub facing: i8,
    pub active_id: Option<u32>,
    pub progress: u16,
    pub seat_support: Option<SurfaceKind>,
    pub air_speed: i8,
    pub impact: u8,
    pub result: Option<ActionResult>,
}

struct Support {
    kind: SurfaceKind,
    id: String,
    left: i32,
}

struct Route {
    id: u32,
    action: Action,
    target_id: String,
    target_offset: f64,
    geometry: (i32, i32),
    replanned: bool,
    ambient: bool,
    from_x: f64,
    from_y: f64,
    elapsed: f64,
    duration: f64,
}

pub struct World {
    pub x: f64,
    pub y: f64,
    pub phase: Phase,
    facing: i8,
    vy: f64,
    impact: u8,
    visual_scale: f64,
    seat_support: Option<SurfaceKind>,
    timer: f64,
    idle: f64,
    route: Option<Route>,
    support: Option<Support>,
    result: Option<ActionResult>,
    serial: u32,
    seed: u32,
    next_visit: f64,
    look_then_sit: bool,
    gait_distance: f64,
}

impl World {
    pub fn new(x: f64, floor: &Surface) -> Self {
        let x = floor.closest(x).unwrap_or(x);
        Self {
            x,
            y: f64::from(floor.y),
            phase: Phase::Idle,
            facing: 1,
            vy: 0.0,
            impact: 0,
            visual_scale: 1.0,
            seat_support: Some(SurfaceKind::Floor),
            timer: 0.0,
            idle: 0.0,
            route: None,
            support: Some(Support {
                kind: floor.kind,
                id: floor.id.clone(),
                left: floor.origin_left,
            }),
            result: None,
            serial: 0,
            seed: 17 ^ x.to_bits() as u32 ^ x.abs() as u32,
            next_visit: 8.5,
            look_then_sit: false,
            gait_distance: 0.0,
        }
    }

    pub fn support_id(&self) -> Option<&str> {
        self.support.as_ref().map(|s| s.id.as_str())
    }

    pub fn event(&self) -> MotionEvent {
        MotionEvent {
            phase: self.phase,
            facing: self.facing,
            seat_support: if matches!(
                self.phase,
                Phase::Idle | Phase::Observe | Phase::Sit | Phase::Rise
            ) {
                self.seat_support
            } else {
                None
            },
            air_speed: if matches!(self.phase, Phase::Fall | Phase::Jump) {
                (self.vy / (23.0 * self.visual_scale))
                    .round()
                    .clamp(-100.0, 100.0) as i8
            } else {
                0
            },
            impact: if self.phase == Phase::Stumble {
                self.impact
            } else {
                0
            },
            progress: match self.phase {
                Phase::Walk => (self.gait_distance % 16000.0).round() as u16,
                Phase::Climb => self.route.as_ref().map_or(0, |route| {
                    (route.elapsed / route.duration * 100.0).clamp(0.0, 100.0) as u16
                }),
                _ => 0,
            },
            active_id: self.route.as_ref().map(|r| r.id),
            result: self.result,
        }
    }

    fn finish(&mut self, outcome: Outcome) {
        if let Some(route) = self.route.take() {
            let outcome = if outcome == Outcome::Arrived && route.replanned {
                Outcome::Replanned
            } else {
                outcome
            };
            self.result = Some(ActionResult {
                id: route.id,
                ok: matches!(outcome, Outcome::Arrived | Outcome::Replanned),
                outcome,
            });
            if route.ambient
                && matches!(outcome, Outcome::Arrived | Outcome::Replanned)
                && self.phase == Phase::Idle
            {
                self.phase = Phase::Observe;
                self.timer = 1.3 + self.random() * 2.2;
            }
        }
        self.idle = 0.0;
    }

    pub fn cancel(&mut self, id: u32) {
        if self.route.as_ref().is_some_and(|route| route.id == id) {
            self.finish(Outcome::Cancelled);
            self.phase = if self.support.is_some() {
                Phase::Idle
            } else {
                Phase::Fall
            };
        }
    }

    pub fn action(
        &mut self,
        action: Action,
        target: &Surface,
        x: Option<f64>,
        scale: f64,
    ) -> Result<u32, &'static str> {
        if matches!(self.phase, Phase::Drag | Phase::Fall | Phase::Stumble) {
            return Err("小黑正在落地或被抓住");
        }
        let target_x = target
            .closest(x.filter(|x| x.is_finite()).unwrap_or(self.x))
            .ok_or("目标窗沿太窄")?;
        let dx = target_x - self.x;
        let rise = self.y - f64::from(target.y);
        let distance = dx.abs();
        let duration = match action {
            Action::Walk if rise.abs() <= 2.0 => distance / (160.0 * scale) + 0.4,
            Action::Jump
                if distance <= 420.0 * scale && rise <= 260.0 * scale && self.support.is_some() =>
            {
                3.0
            }
            Action::Climb
                if distance <= 540.0 * scale && rise > 35.0 * scale && rise <= 780.0 * scale =>
            {
                (0.58 + rise / (850.0 * scale) + distance / (1050.0 * scale)).clamp(0.65, 1.8)
            }
            Action::Portal => 0.48,
            _ => return Err("这个动作够不到目标"),
        };
        if matches!(action, Action::Walk)
            && (self.support_id() != Some(target.id.as_str())
                || !target.spans.iter().any(|&(left, right)| {
                    self.x.min(target_x) >= f64::from(left)
                        && self.x.max(target_x) < f64::from(right)
                }))
        {
            return Err("目标与当前落脚点不相连");
        }
        self.finish(Outcome::Cancelled);
        self.serial = self.serial.wrapping_add(1).max(1);
        if distance > 8.0 * scale {
            self.facing = if dx.is_sign_positive() { 1 } else { -1 };
        }
        self.route = Some(Route {
            id: self.serial,
            action,
            target_id: target.id.clone(),
            target_offset: target_x - f64::from(target.origin_left),
            geometry: (target.origin_left, target.y),
            replanned: false,
            ambient: false,
            from_x: self.x,
            from_y: self.y,
            elapsed: 0.0,
            duration,
        });
        self.phase = match action {
            Action::Walk => Phase::Walk,
            Action::Jump => {
                self.support = None;
                self.vy = -(2.0 * 1900.0 * scale * (rise.max(0.0) + 135.0 * scale)).sqrt();
                Phase::Jump
            }
            Action::Climb => {
                self.support = None;
                Phase::Climb
            }
            Action::Portal => Phase::Portal,
        };
        Ok(self.serial)
    }

    pub fn drag_to(&mut self, x: f64, y: f64) {
        self.finish(Outcome::Cancelled);
        self.support = None;
        self.vy = 0.0;
        self.x = x;
        self.y = y;
        self.phase = Phase::Drag;
    }

    pub fn release(&mut self) {
        if self.phase == Phase::Drag {
            self.phase = Phase::Fall;
        }
    }

    fn land(&mut self, surface: &Surface, impact: u8) {
        if surface.kind == SurfaceKind::Floor {
            self.x = surface.closest(self.x).unwrap_or(self.x);
        }
        self.y = f64::from(surface.y);
        self.support = Some(Support {
            kind: surface.kind,
            id: surface.id.clone(),
            left: surface.origin_left,
        });
        self.vy = 0.0;
        self.impact = impact;
        self.phase = if impact > 0 {
            Phase::Stumble
        } else {
            Phase::Idle
        };
        self.timer = if impact > 0 {
            0.35 + 0.68 * f64::from(impact) / 100.0
        } else {
            0.0
        };
    }

    fn find_landing(&self, surfaces: &[Surface], next_y: f64) -> Option<usize> {
        surfaces
            .iter()
            .enumerate()
            .filter(|(_, surface)| {
                let y = f64::from(surface.y);
                surface.kind != SurfaceKind::Icon
                    && surface.contains(self.x)
                    && y >= self.y
                    && y <= next_y
            })
            .min_by_key(|(_, surface)| surface.y)
            .map(|(index, _)| index)
    }

    pub fn step(&mut self, surfaces: &[Surface], dt: f64, scale: f64) {
        if self.phase == Phase::Drag || surfaces.is_empty() {
            return;
        }
        self.visual_scale = scale;
        let dt = dt.clamp(0.0, 0.05);
        if let Some(support) = self.support.as_mut() {
            let retained = surfaces
                .iter()
                .find(|s| s.id == support.id)
                .filter(|surface| {
                    surface.contains(self.x + f64::from(surface.origin_left - support.left))
                });
            if let Some(surface) = retained {
                self.x += f64::from(surface.origin_left - support.left);
                self.y = f64::from(surface.y);
                support.left = surface.origin_left;
            } else {
                self.support = None;
                self.finish(Outcome::TargetLost);
                self.phase = Phase::Fall;
            }
        }
        if let Some(route) = self.route.as_mut() {
            let target = surfaces.iter().find(|s| s.id == route.target_id);
            if let Some((target, aim_x)) = target.and_then(|s| {
                s.closest(f64::from(s.origin_left) + route.target_offset)
                    .map(|x| (s, x))
            }) {
                let geometry = (target.origin_left, target.y);
                if geometry != route.geometry {
                    route.replanned = true;
                    route.geometry = geometry;
                }
                route.elapsed += dt;
                let dx = aim_x - self.x;
                match route.action {
                    Action::Walk => {
                        // Accelerate on departure and ease into the last footfall.
                        let speed = (route.elapsed * 700.0)
                            .min(180.0)
                            .min((2.0 * 600.0 * dx.abs() / scale).sqrt())
                            .max(18.0);
                        let step = dx.clamp(-speed * scale * dt, speed * scale * dt);
                        self.x += step;
                        self.gait_distance += step.abs() / scale;
                        if (aim_x - self.x).abs() <= 0.5 * scale {
                            self.x = aim_x;
                            self.land(target, 0);
                            self.finish(Outcome::Arrived);
                        }
                    }
                    Action::Climb => {
                        let t = (route.elapsed / route.duration).min(1.0);
                        let grab_x = aim_x;
                        let grab_y = f64::from(target.y) + 76.0 * scale;
                        let (from, to, progress) = if t < 0.57 {
                            (route.from_y, grab_y, t / 0.57)
                        } else {
                            (grab_y, f64::from(target.y), (t - 0.57) / 0.43)
                        };
                        let ease = progress * progress * (3.0 - 2.0 * progress);
                        self.x = route.from_x + (grab_x - route.from_x) * (t / 0.65).min(1.0);
                        self.y = from + (to - from) * ease;
                        if t >= 1.0 {
                            self.land(target, 0);
                            self.finish(Outcome::Arrived);
                        }
                    }
                    Action::Portal if route.elapsed >= route.duration => {
                        self.x = aim_x;
                        self.land(target, 0);
                        self.finish(Outcome::Arrived);
                    }
                    Action::Jump => {
                        self.x += dx.clamp(-540.0 * scale * dt, 540.0 * scale * dt);
                        if route.elapsed >= route.duration {
                            self.finish(Outcome::Blocked);
                            self.phase = Phase::Fall;
                        }
                    }
                    Action::Portal => {}
                }
            } else {
                self.finish(Outcome::TargetLost);
                self.phase = if self.support.is_some() {
                    Phase::Idle
                } else {
                    Phase::Fall
                };
            }
        }

        if matches!(self.phase, Phase::Jump | Phase::Fall) {
            self.vy += 1900.0 * scale * dt;
            let next_y = self.y + self.vy * dt;
            if let Some(index) = self.find_landing(surfaces, next_y) {
                let surface = &surfaces[index];
                let ok = self
                    .route
                    .as_ref()
                    .is_some_and(|route| route.target_id == surface.id);
                let impact = (self.vy / (19.0 * scale)).clamp(12.0, 100.0) as u8;
                self.land(surface, impact);
                self.finish(if ok {
                    Outcome::Arrived
                } else {
                    Outcome::Blocked
                });
            } else {
                self.y = next_y;
                let bottom = surfaces
                    .iter()
                    .filter(|s| s.kind == SurfaceKind::Floor)
                    .map(|s| s.y)
                    .max();
                if let Some(bottom) = bottom {
                    if self.y > f64::from(bottom) + 60.0 * scale {
                        if let Some(floor) = surfaces
                            .iter()
                            .filter(|s| s.kind == SurfaceKind::Floor)
                            .min_by(|a, b| {
                                let da = a.closest(self.x).map_or(f64::MAX, |x| (x - self.x).abs());
                                let db = b.closest(self.x).map_or(f64::MAX, |x| (x - self.x).abs());
                                da.total_cmp(&db)
                            })
                        {
                            self.x = floor.closest(self.x).unwrap_or(self.x);
                            self.land(floor, 90);
                            self.finish(Outcome::Blocked);
                        }
                    }
                }
            }
        }
        if self.phase == Phase::Stumble {
            self.timer -= dt;
            if self.timer <= 0.0 {
                self.phase = Phase::Idle;
            }
        }
        self.seat_support = self.support.as_ref().and_then(|support| {
            let surface = surfaces.iter().find(|surface| surface.id == support.id)?;
            let radius = 25.0 * scale;
            match support.kind {
                SurfaceKind::Floor => Some(SurfaceKind::Floor),
                SurfaceKind::Window
                    if surface.spans.iter().any(|&(left, right)| {
                        self.x - radius >= f64::from(left) && self.x + radius < f64::from(right)
                    }) =>
                {
                    Some(SurfaceKind::Window)
                }
                _ => None,
            }
        });
    }

    pub fn settle_near_pointer(&mut self) {
        if self.phase == Phase::Walk && self.route.as_ref().is_some_and(|route| route.ambient) {
            self.finish(Outcome::Cancelled);
            self.phase = Phase::Idle;
        }
        self.idle = 0.0;
    }

    fn random(&mut self) -> f64 {
        self.seed = self.seed.wrapping_mul(1664525).wrapping_add(1013904223);
        f64::from(self.seed) / f64::from(u32::MAX)
    }

    pub fn stop_exploring(&mut self) {
        self.settle_near_pointer();
        if matches!(self.phase, Phase::Sit | Phase::Observe | Phase::Rise) {
            self.phase = Phase::Idle;
        }
    }

    pub fn patrol(&mut self, surfaces: &[Surface], dt: f64, scale: f64) {
        if matches!(self.phase, Phase::Observe | Phase::Sit | Phase::Rise) {
            self.timer -= dt;
            if self.timer > 0.0 {
                return;
            }
            self.phase = match self.phase {
                Phase::Observe if self.look_then_sit && self.seat_support.is_some() => {
                    self.timer = 5.0 + self.random() * 15.0;
                    Phase::Sit
                }
                Phase::Sit => {
                    self.timer = 0.65;
                    Phase::Rise
                }
                _ => Phase::Idle,
            };
            return;
        }
        if self.phase != Phase::Idle {
            self.idle = 0.0;
            return;
        }
        self.idle += dt;
        if self.idle < self.next_visit {
            return;
        }
        self.idle = 0.0;
        self.next_visit = 4.0 + self.random() * 9.0;
        let Some(support) = surfaces.iter().find(|s| self.support_id() == Some(&s.id)) else {
            return;
        };
        let choice = self.random();
        self.look_then_sit = choice > 0.23;
        let mut candidates = Vec::new();
        for target in surfaces
            .iter()
            .filter(|s| s.id != support.id && s.kind != SurfaceKind::Icon)
        {
            let rise = (self.y - f64::from(target.y)) / scale;
            let aim = if rise < -30.0 && support.kind == SurfaceKind::Window {
                [support.left - 58, support.right + 58]
                    .into_iter()
                    .map(f64::from)
                    .filter(|x| target.contains(*x))
                    .min_by(|a, b| (self.x - *a).abs().total_cmp(&(self.x - *b).abs()))
            } else {
                Some(self.x)
            };
            let Some(x) = aim.and_then(|x| target.closest(x)) else {
                continue;
            };
            let reach = (x - self.x).abs() / scale;
            let action = if rise > 55.0 && rise < 720.0 && reach < 400.0 {
                Action::Climb
            } else if rise < -30.0 && reach < 320.0 {
                Action::Jump
            } else {
                continue;
            };
            let x = if matches!(action, Action::Climb) {
                // Leave room on both sides of the hips when a climb leads to a rest.
                let margin = 28.0 * scale;
                target
                    .spans
                    .iter()
                    .filter_map(|&(left, right)| {
                        let lo = f64::from(left) + margin;
                        let hi = f64::from(right) - margin;
                        (lo <= hi).then(|| x.clamp(lo, hi))
                    })
                    .min_by(|a, b| (a - x).abs().total_cmp(&(b - x).abs()))
                    .unwrap_or(x)
            } else {
                x
            };
            candidates.push((action, target, x));
        }
        let planned = if choice > 0.40 && !candidates.is_empty() {
            let idx = (self.random() * candidates.len() as f64) as usize;
            candidates.get(idx.min(candidates.len() - 1)).copied()
        } else if choice > 0.12 {
            let direction = if self.random() > 0.5 { 1.0 } else { -1.0 };
            let distance = (65.0 + self.random() * 250.0) * scale;
            let x = support
                .closest(self.x + direction * distance)
                .unwrap_or(self.x);
            let x = if (x - self.x).abs() < 25.0 * scale {
                self.x - direction * distance
            } else {
                x
            };
            Some((Action::Walk, support, x))
        } else {
            None
        };
        if let Some((action, target, x)) = planned {
            if self.action(action, target, Some(x), scale).is_ok() {
                if let Some(route) = self.route.as_mut() {
                    route.ambient = true;
                }
                return;
            }
        }
        self.phase = Phase::Observe;
        self.timer = 1.25;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn floor() -> Surface {
        Surface::floor("floor-1".into(), 0, 1600, 900, 0)
    }

    fn ledge(left: i32, y: i32) -> Surface {
        Surface::window("window-1".into(), left, left + 500, y, "Editor".into())
    }

    fn advance(world: &mut World, surfaces: &[Surface], frames: usize) {
        for _ in 0..frames {
            world.step(surfaces, 1.0 / 60.0, 1.0);
        }
    }

    #[test]
    fn climbs_follows_the_ledge_and_falls_when_it_disappears() {
        let mut world = World::new(280.0, &floor());
        let initial = [floor(), ledge(350, 450)];
        let action = world.action(Action::Climb, &initial[1], None, 1.0).unwrap();
        advance(&mut world, &initial, 100);
        assert_eq!(world.support.as_ref().unwrap().id, "window-1");
        assert_eq!(world.event().result.unwrap().id, action);
        let previous_x = world.x;
        world.step(&[floor(), ledge(390, 425)], 1.0 / 60.0, 1.0);
        assert_eq!(world.x, previous_x + 40.0);
        assert_eq!(world.y, 425.0);
        world.step(&[floor()], 1.0 / 60.0, 1.0);
        assert_eq!(world.phase, Phase::Fall);
        advance(&mut world, &[floor()], 50);
        assert_eq!(world.phase, Phase::Stumble);
        assert!(world.event().impact > 60);
        advance(&mut world, &[floor()], 90);
        assert_eq!(world.phase, Phase::Idle);
    }

    #[test]
    fn drop_lands_on_first_visible_surface_below_the_grab() {
        let mut world = World::new(100.0, &floor());
        let scene = [floor(), ledge(300, 480)];
        world.drag_to(375.0, 360.0);
        world.release();
        advance(&mut world, &scene, 35);
        assert_eq!(world.y, 480.0);
        assert_eq!(world.support.as_ref().unwrap().id, "window-1");
    }

    #[test]
    fn supports_are_half_open_and_stale_routes_fail() {
        let mut world = World::new(280.0, &floor());
        let old = ledge(320, 420);
        let id = world.action(Action::Climb, &old, None, 1.0).unwrap();
        advance(&mut world, &[floor()], 5);
        let result = world.event().result.unwrap();
        assert_eq!(result.id, id);
        assert!(!result.ok);
        assert_eq!(result.outcome, Outcome::TargetLost);
        assert!(!old.contains(old.right as f64));
    }

    #[test]
    fn jumps_clear_of_the_ledge_and_recovers_on_the_floor() {
        let scene = [floor(), ledge(280, 480)];
        let mut world = World::new(285.0, &scene[0]);
        world.action(Action::Climb, &scene[1], None, 1.0).unwrap();
        advance(&mut world, &scene, 140);
        world
            .action(Action::Jump, &scene[0], Some(200.0), 1.0)
            .unwrap();
        advance(&mut world, &scene, 85);
        assert_eq!(world.support_id(), Some("floor-1"));
        assert_eq!(world.event().result.unwrap().outcome, Outcome::Arrived);
        assert_eq!(world.phase, Phase::Stumble);
        advance(&mut world, &scene, 55);
        assert_eq!(world.phase, Phase::Idle);
    }

    #[test]
    fn route_follows_a_moved_window_and_reports_replanning() {
        let mut world = World::new(280.0, &floor());
        world
            .action(Action::Climb, &ledge(300, 450), None, 1.0)
            .unwrap();
        advance(&mut world, &[floor(), ledge(320, 465)], 120);
        assert_eq!(world.y, 465.0);
        assert_eq!(world.event().result.unwrap().outcome, Outcome::Replanned);
    }

    #[test]
    fn only_wide_supported_surfaces_provide_a_seat() {
        let floor = floor();
        let mut world = World::new(330.0, &floor);
        assert_eq!(world.event().seat_support, Some(SurfaceKind::Floor));
        let narrow = Surface::window("narrow".into(), 300, 338, 480, "Narrow".into());
        world.action(Action::Portal, &narrow, None, 1.0).unwrap();
        let scene = [floor.clone(), narrow];
        advance(&mut world, &scene, 45);
        assert_eq!(world.support_id(), Some("narrow"));
        assert_eq!(world.event().seat_support, None);
        let ledge = ledge(300, 450);
        world
            .action(Action::Portal, &ledge, Some(400.0), 1.0)
            .unwrap();
        advance(&mut world, &[floor.clone(), scene[1].clone(), ledge], 45);
        assert_eq!(world.event().seat_support, Some(SurfaceKind::Window));
        world.step(&[floor], 1.0 / 60.0, 1.0);
        assert_eq!(world.phase, Phase::Fall);
        assert_eq!(world.event().seat_support, None);
        assert!(world.event().air_speed > 0);
    }

    #[test]
    fn walking_updates_physical_position_and_reports_completion() {
        let mut world = World::new(700.0, &floor());
        let id = world
            .action(Action::Walk, &floor(), Some(900.0), 1.0)
            .unwrap();
        advance(&mut world, &[floor()], 80);
        assert_eq!(world.x, 900.0);
        let result = world.event().result.unwrap();
        assert_eq!(result.id, id);
        assert!(result.ok);
    }
}
