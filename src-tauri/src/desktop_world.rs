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
pub struct ActionResult {
    pub id: u32,
    pub ok: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct MotionEvent {
    pub phase: Phase,
    pub facing: i8,
    pub active_id: Option<u32>,
    pub result: Option<ActionResult>,
}

struct Support {
    id: String,
    left: i32,
}

struct Route {
    id: u32,
    action: Action,
    target_id: String,
    target_offset: f64,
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
    timer: f64,
    idle: f64,
    route: Option<Route>,
    support: Option<Support>,
    result: Option<ActionResult>,
    serial: u32,
    patrols: u32,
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
            timer: 0.0,
            idle: 0.0,
            route: None,
            support: Some(Support {
                id: floor.id.clone(),
                left: floor.origin_left,
            }),
            result: None,
            serial: 0,
            patrols: 0,
        }
    }

    pub fn support_id(&self) -> Option<&str> {
        self.support.as_ref().map(|s| s.id.as_str())
    }

    pub fn event(&self) -> MotionEvent {
        MotionEvent {
            phase: self.phase,
            facing: self.facing,
            active_id: self.route.as_ref().map(|r| r.id),
            result: self.result,
        }
    }

    fn finish(&mut self, ok: bool) {
        if let Some(route) = self.route.take() {
            self.result = Some(ActionResult { id: route.id, ok });
        }
        self.idle = 0.0;
    }

    pub fn cancel(&mut self, id: u32) {
        if self.route.as_ref().is_some_and(|route| route.id == id) {
            self.finish(false);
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
        self.finish(false);
        self.serial = self.serial.wrapping_add(1).max(1);
        if distance > 8.0 * scale {
            self.facing = if dx.is_sign_positive() { 1 } else { -1 };
        }
        self.route = Some(Route {
            id: self.serial,
            action,
            target_id: target.id.clone(),
            target_offset: target_x - f64::from(target.origin_left),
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
        self.finish(false);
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

    fn land(&mut self, surface: &Surface, hard: bool) {
        if surface.kind == SurfaceKind::Floor {
            self.x = surface.closest(self.x).unwrap_or(self.x);
        }
        self.y = f64::from(surface.y);
        self.support = Some(Support {
            id: surface.id.clone(),
            left: surface.origin_left,
        });
        self.vy = 0.0;
        self.phase = if hard { Phase::Stumble } else { Phase::Idle };
        self.timer = if hard { 0.8 } else { 0.0 };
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
                self.finish(false);
                self.phase = Phase::Fall;
            }
        }
        if let Some(route) = self.route.as_mut() {
            let target = surfaces.iter().find(|s| s.id == route.target_id);
            if let Some((target, aim_x)) = target.and_then(|s| {
                s.closest(f64::from(s.origin_left) + route.target_offset)
                    .map(|x| (s, x))
            }) {
                route.elapsed += dt;
                let dx = aim_x - self.x;
                match route.action {
                    Action::Walk => {
                        self.x += dx.clamp(-160.0 * scale * dt, 160.0 * scale * dt);
                        if dx.abs() <= 160.0 * scale * dt {
                            self.land(target, false);
                            self.finish(true);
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
                            self.land(target, false);
                            self.finish(true);
                        }
                    }
                    Action::Portal if route.elapsed >= route.duration => {
                        self.x = aim_x;
                        self.land(target, false);
                        self.finish(true);
                    }
                    Action::Jump => {
                        self.x += dx.clamp(-540.0 * scale * dt, 540.0 * scale * dt);
                        if route.elapsed >= route.duration {
                            self.finish(false);
                            self.phase = Phase::Fall;
                        }
                    }
                    Action::Portal => {}
                }
            } else {
                self.finish(false);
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
                let hard = self.phase == Phase::Fall && self.vy > 620.0 * scale;
                self.land(surface, hard);
                self.finish(ok);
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
                            self.land(floor, true);
                            self.finish(false);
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
    }

    pub fn settle_near_pointer(&mut self) {
        if self.phase == Phase::Walk && self.route.as_ref().is_some_and(|route| route.ambient) {
            self.finish(false);
            self.phase = Phase::Idle;
        }
        self.idle = 0.0;
    }

    pub fn patrol(&mut self, surfaces: &[Surface], dt: f64, scale: f64) {
        if self.phase != Phase::Idle {
            self.idle = 0.0;
            return;
        }
        self.idle += dt;
        if self.idle < 12.0 {
            return;
        }
        self.idle = 0.0;
        self.patrols = self.patrols.wrapping_add(1);
        if self.patrols.is_multiple_of(3) {
            let candidate = surfaces
                .iter()
                .filter(|surface| {
                    let rise = self.y - f64::from(surface.y);
                    surface.kind == SurfaceKind::Window
                        && rise > 55.0 * scale
                        && rise < 740.0 * scale
                })
                .filter_map(|surface| {
                    surface
                        .closest(self.x)
                        .map(|x| (surface, (x - self.x).abs()))
                })
                .filter(|(_, distance)| *distance <= 400.0 * scale)
                .min_by(|(_, a), (_, b)| a.total_cmp(b));
            if let Some((surface, _)) = candidate {
                if self.action(Action::Climb, surface, None, scale).is_ok() {
                    return;
                }
            }
        }
        if let Some(support) = surfaces.iter().find(|s| self.support_id() == Some(&s.id)) {
            let direction = if self.patrols.is_multiple_of(2) {
                1.0
            } else {
                -1.0
            };
            let x = self.x + direction * 120.0 * scale;
            if self.action(Action::Walk, support, Some(x), scale).is_ok() {
                if let Some(route) = self.route.as_mut() {
                    route.ambient = true;
                }
            }
        }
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
        assert!(!old.contains(old.right as f64));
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
