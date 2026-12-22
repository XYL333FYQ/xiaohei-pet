use serde::{Deserialize, Serialize};

/// 拖拽速度平滑时间常数（秒）
const FLING_SMOOTHING_S: f64 = 0.05;
/// 低于这个速度（px/s，按 1x 缩放）松手不算抛
const FLING_MIN_SPEED: f64 = 320.0;
/// 抛出时保留的指针速度比例，略小于 1 让小黑显得有分量
const FLING_KEEP: f64 = 0.8;
const FLING_MAX_VX: f64 = 1100.0;
const FLING_MAX_UP: f64 = 950.0;
const FLING_MAX_DOWN: f64 = 900.0;
/// 水平空气阻力（1/s）
const FLING_AIR_DRAG: f64 = 0.9;
/// 落地时横向速度超过它（px/s）就踉跄一下
const FLING_STUMBLE_VX: f64 = 350.0;
/// 撞屏幕边缘后保留的水平速度比例
const FLING_WALL_BOUNCE: f64 = 0.35;

/// 100% 大小时小黑在屏幕上的高度（逻辑像素），和 desktop_runtime 的 headroom 一致
pub const PET_HEIGHT_PX: f64 = 248.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoamRange {
    /// 默认留在附近：SPEC 要求“大幅放慢至不打扰工作”
    #[default]
    Compact,
    Normal,
    Wide,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoamFrequency {
    #[default]
    Low,
    Medium,
    High,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PatrolConfig {
    pub roam_range: RoamRange,
    pub roam_frequency: RoamFrequency,
    pub window_interaction: bool,
}

impl Default for PatrolConfig {
    fn default() -> Self {
        Self {
            roam_range: RoamRange::Compact,
            roam_frequency: RoamFrequency::Low,
            window_interaction: false,
        }
    }
}

impl PatrolConfig {
    pub fn visit_interval_bounds(self) -> (f64, f64) {
        match self.roam_frequency {
            // 安静：2~4 分钟才自己动一次；日常：45~90 秒；活泼：15~35 秒
            RoamFrequency::Low => (120.0, 240.0),
            RoamFrequency::Medium => (45.0, 90.0),
            RoamFrequency::High => (15.0, 35.0),
        }
    }

    fn walk_distance_bounds(self) -> (f64, f64) {
        match self.roam_range {
            RoamRange::Compact => (60.0, 220.0),
            RoamRange::Normal => (130.0, 560.0),
            RoamRange::Wide => (240.0, 1150.0),
        }
    }

    fn climb_limits(self) -> (f64, f64) {
        match self.roam_range {
            RoamRange::Compact => (520.0, 320.0),
            RoamRange::Normal => (760.0, 520.0),
            RoamRange::Wide => (780.0, 540.0),
        }
    }

    fn jump_reach_limit(self) -> f64 {
        match self.roam_range {
            RoamRange::Compact => 250.0,
            RoamRange::Normal => 410.0,
            RoamRange::Wide => 420.0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SurfaceKind {
    Floor,
    Window,
    Icon,
}

/// 帧间隔来自系统计时，休眠唤醒或时钟跳变时可能是 NaN/无穷/负数；一帧最多推进 50ms。
fn safe_dt(dt: f64) -> f64 {
    if dt.is_finite() {
        dt.clamp(0.0, 0.05)
    } else {
        0.0
    }
}

/// DPI 缩放取不到或异常（0、负数、NaN）时按 100% 算，避免除零把坐标算成 NaN 后再也回不来。
fn safe_scale(scale: f64) -> f64 {
    if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    }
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
    /// 水平速度（拖拽时为指针速度，被抛出或跳跃时为飞行速度），±100 约等于 ±900px/s，供前端做摆动
    pub drift: i8,
    pub impact: u8,
    pub result: Option<ActionResult>,
}

/// 拖拽时“手抓在小黑身上哪里”。
///
/// 两块屏幕缩放不同时，窗口过到另一块屏会跟着变大或变小。抓握点如果立刻按新缩放换算，
/// 窗口中心会被推回原来那块屏，系统又把窗口缩回去，于是在交界处一大一小来回闪。
/// 这里规定：换算后窗口中心仍留在同一块屏里才换，否则先保持窗口中心不动。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DragGrip {
    anchor: (f64, f64),
    scale: Option<f64>,
}

impl DragGrip {
    /// `anchor` 是按下时指针在窗口里的位置（逻辑像素）。
    pub fn new(anchor: (f64, f64)) -> Self {
        Self {
            anchor,
            scale: None,
        }
    }

    pub fn anchor(&self) -> (f64, f64) {
        self.anchor
    }

    /// 指针和窗口大小都是物理像素，返回小黑脚底该在的位置（物理像素）。
    pub fn feet(
        &mut self,
        cursor: (f64, f64),
        size: (f64, f64),
        scale: f64,
        screens: &[Screen],
    ) -> (f64, f64) {
        let scale = safe_scale(scale);
        let center = |grip: f64| {
            (
                cursor.0 + (size.0 * 0.5 / scale - self.anchor.0) * grip,
                cursor.1 + (size.1 * 0.5 / scale - self.anchor.1) * grip,
            )
        };
        let held = self.scale.unwrap_or(scale);
        let mut grip = held;
        if held != scale {
            let (now, next) = (center(held), center(scale));
            let on = |point| nearest(screens, point, |s| *s);
            if on(now) == on(next) {
                grip = scale;
            }
        }
        let (x, y) = center(grip);
        self.scale = Some(grip);
        (x, y + size.1 * (FEET_RATIO - 0.5))
    }
}

/// 小黑脚底在窗口高度里的位置（从上往下的比例）
pub const FEET_RATIO: f64 = 0.86;

/// 一块屏幕的完整范围（含任务栏，物理像素，可以是负坐标）
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Screen {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

/// 离这个点最近的那一块；右边和下边不算在内，正好落在接缝上时归右边/下边那块。
fn nearest<T>(items: &[T], (x, y): (f64, f64), rect: impl Fn(&T) -> Screen) -> Option<&T> {
    let outside = |v: f64, lo: i32, hi: i32| {
        let (lo, hi) = (f64::from(lo), f64::from(hi));
        if v < lo {
            lo - v
        } else if v >= hi {
            v - hi + 1e-6
        } else {
            0.0
        }
    };
    let distance = |item: &T| {
        let r = rect(item);
        outside(x, r.left, r.right).hypot(outside(y, r.top, r.bottom))
    };
    items
        .iter()
        .min_by(|a, b| distance(a).total_cmp(&distance(b)))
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

/// 起跳前下蹲蓄力的时长（秒）
pub const JUMP_WINDUP_SEC: f64 = 0.16;

pub struct World {
    pub x: f64,
    pub y: f64,
    pub phase: Phase,
    facing: i8,
    vx: f64,
    vy: f64,
    fall_start_y: f64,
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
    patrol_config: PatrolConfig,
    /// 拖拽中按帧平滑的指针速度（px/s），松手时用作抛出初速度
    fling: (f64, f64),
    /// 设置里的角色大小（1.0 = 100%），决定甩高时屏幕顶要留多少空
    pet_scale: f64,
    /// 起跳前先下蹲蓄力的剩余秒数；这段时间原地不动，前端播下蹲
    jump_windup: f64,
}

impl World {
    pub fn new(x: f64, floor: &Surface) -> Self {
        let x = floor.closest(x).unwrap_or(x);
        let time_entropy = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0u32, |d| {
                (d.subsec_nanos() ^ (d.as_secs() as u32)).wrapping_mul(2_654_435_761)
            });
        let patrol_config = PatrolConfig::default();
        let (min_visit, _) = patrol_config.visit_interval_bounds();
        Self {
            x,
            y: f64::from(floor.y),
            phase: Phase::Idle,
            facing: 1,
            vx: 0.0,
            vy: 0.0,
            fall_start_y: f64::from(floor.y),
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
            seed: (17 ^ x.to_bits() as u32 ^ x.abs() as u32 ^ time_entropy).max(1),
            next_visit: min_visit + 2.0,
            look_then_sit: false,
            gait_distance: 0.0,
            patrol_config,
            fling: (0.0, 0.0),
            pet_scale: 1.0,
            jump_windup: 0.0,
        }
    }

    pub fn set_pet_scale(&mut self, pet_scale: f64) {
        if pet_scale.is_finite() {
            self.pet_scale = pet_scale.clamp(0.35, 1.45);
        }
    }

    pub fn set_patrol_config(&mut self, config: PatrolConfig) {
        self.patrol_config = config;
        let (min_v, max_v) = config.visit_interval_bounds();
        if self.next_visit > max_v {
            self.next_visit = max_v;
        } else if self.next_visit < min_v {
            self.next_visit = min_v;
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
            air_speed: if self.phase == Phase::Jump && self.jump_windup > 0.0 {
                0
            } else if matches!(self.phase, Phase::Fall | Phase::Jump) {
                (self.vy / (23.0 * self.visual_scale))
                    .round()
                    .clamp(-100.0, 100.0) as i8
            } else {
                0
            },
            drift: {
                let vx = match self.phase {
                    Phase::Drag => self.fling.0,
                    Phase::Fall if self.route.is_none() => self.vx,
                    Phase::Jump if self.jump_windup <= 0.0 => self.vx,
                    _ => 0.0,
                };
                (vx / (9.0 * self.visual_scale.max(0.1)))
                    .round()
                    .clamp(-100.0, 100.0) as i8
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
            Action::Portal => 0.44,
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
                let g = 1900.0 * scale;
                let vy0 = -(2.0 * g * (rise.max(0.0) + 135.0 * scale)).sqrt();
                self.vy = vy0;
                let flight_time =
                    ((-vy0 + (vy0 * vy0 - 2.0 * g * rise).max(0.0).sqrt()) / g).max(0.16);
                self.vx = (dx / flight_time).clamp(-680.0 * scale, 680.0 * scale);
                self.fall_start_y = self.y;
                self.jump_windup = JUMP_WINDUP_SEC;
                Phase::Jump
            }
            Action::Climb => {
                self.support = None;
                self.vx = 0.0;
                Phase::Climb
            }
            Action::Portal => {
                self.vx = 0.0;
                Phase::Portal
            }
        };
        Ok(self.serial)
    }

    /// 带帧间隔的拖拽：在 `drag_to` 之外顺便估计指针速度，供松手时“抛出去”。
    /// 鼠标停住后速度会在约 0.1s 内衰减到 0，所以按住不动再松手仍是原地下落。
    pub fn drag_move(&mut self, x: f64, y: f64, dt: f64, scale: f64) {
        if !x.is_finite() || !y.is_finite() {
            return;
        }
        // 速度估计要用真实帧间隔（不按 step 的 50ms 钳位），只挡掉 NaN/无穷
        let dt = if dt.is_finite() { dt } else { 0.0 };
        let scale = safe_scale(scale);
        let continuing = self.phase == Phase::Drag;
        let (px, py) = (self.x, self.y);
        self.drag_to(x, y);
        self.visual_scale = scale;
        if continuing && dt > 1e-4 {
            let k = 1.0 - (-dt / FLING_SMOOTHING_S).exp();
            let (ix, iy) = ((x - px) / dt, (y - py) / dt);
            self.fling.0 += (ix - self.fling.0) * k;
            self.fling.1 += (iy - self.fling.1) * k;
        } else {
            self.fling = (0.0, 0.0);
        }
    }

    pub fn drag_to(&mut self, x: f64, y: f64) {
        if !x.is_finite() || !y.is_finite() {
            return;
        }
        self.finish(Outcome::Cancelled);
        self.support = None;
        self.vx = 0.0;
        self.vy = 0.0;
        self.fall_start_y = y;
        self.x = x;
        self.y = y;
        self.phase = Phase::Drag;
    }

    pub fn release(&mut self) {
        if self.phase == Phase::Drag {
            let scale = self.visual_scale.max(0.1);
            let (fx, fy) = std::mem::take(&mut self.fling);
            // 轻轻松手不算抛：低于阈值仍是原地下落，避免手抖带出漂移
            if fx.hypot(fy) > FLING_MIN_SPEED * scale {
                self.vx = (fx * FLING_KEEP).clamp(-FLING_MAX_VX * scale, FLING_MAX_VX * scale);
                self.vy = (fy * FLING_KEEP).clamp(-FLING_MAX_UP * scale, FLING_MAX_DOWN * scale);
                if self.vx.abs() > 40.0 * scale {
                    self.facing = if self.vx > 0.0 { 1 } else { -1 };
                }
            } else {
                self.vx = 0.0;
                self.vy = 0.0;
            }
            self.fall_start_y = self.y;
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
        self.vx = 0.0;
        self.vy = 0.0;
        self.fall_start_y = f64::from(surface.y);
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

    /// 被抛出后的水平飞行：空气阻力减速，撞到屏幕左右边缘时轻轻弹回。
    fn fly_sideways(&mut self, surfaces: &[Surface], dt: f64, scale: f64) {
        let before = self.x;
        self.x += self.vx * dt;
        self.vx *= (-FLING_AIR_DRAG * dt).exp();
        if self.vx.abs() < 8.0 * scale {
            self.vx = 0.0;
        }
        // “墙”取地面上能站的最左/最右位置，落地时就不会再被吸回去一截。
        // 几块屏上下错开时只算脚下还有地面的那几块：上面的宽屏比下面的窄屏多出来的那一截，
        // 对下面的小黑来说是谁也看不见的空地，不能飞进去。
        let below = |s: &&Surface| s.kind == SurfaceKind::Floor && f64::from(s.y) >= self.y;
        let edges = || surfaces.iter().filter(below);
        // 本来就在这几块屏外面时（比如刚拔掉显示器）按全部屏幕算，免得横向瞬移
        let inside = edges().any(|s| f64::from(s.left) <= before)
            && edges().any(|s| f64::from(s.right) >= before);
        let (mut left, mut right) = (f64::MAX, f64::MIN);
        for floor in surfaces
            .iter()
            .filter(|s| s.kind == SurfaceKind::Floor && (!inside || below(s)))
        {
            if let (Some(l), Some(r)) = (
                floor.closest(f64::NEG_INFINITY),
                floor.closest(f64::INFINITY),
            ) {
                left = left.min(l);
                right = right.max(r);
            }
        }
        if left < right {
            if self.x < left {
                self.x = left;
                self.vx = self.vx.abs() * FLING_WALL_BOUNCE;
            } else if self.x > right {
                self.x = right;
                self.vx = -self.vx.abs() * FLING_WALL_BOUNCE;
            }
        }
    }

    /// 抛得太高时在屏幕顶部挡住，保证整只小黑（100% 时约 248px 高，跟着角色大小变）留在可见区域里。
    /// 多块显示器上下不对齐时，按小黑脚下那块屏的顶来挡：不然在矮的那块屏上会被甩进
    /// 高屏顶部和矮屏顶部之间那块谁也看不见的区域。横着飞进另一块更矮的屏时也一样往下收。
    fn stop_at_ceiling(&mut self, surfaces: &[Surface], scale: f64) {
        let floors_with_top = || {
            surfaces
                .iter()
                .filter(|s| s.kind == SurfaceKind::Floor && s.monitor_top > i32::MIN)
        };
        let top = floors_with_top()
            .filter(|s| s.contains(self.x))
            .map(|s| s.monitor_top)
            .min()
            .or_else(|| floors_with_top().map(|s| s.monitor_top).min());
        if let Some(top) = top {
            let ceiling = f64::from(top) + PET_HEIGHT_PX * self.pet_scale * scale;
            if self.y < ceiling {
                self.y = ceiling;
                if self.vy < 0.0 {
                    self.vy = 0.0;
                }
            }
        }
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
        // 显示器睡眠、拔插的一瞬间系统可能报“一块屏都没有”：原地等着，别当成地板没了往下掉
        if self.phase == Phase::Drag || !surfaces.iter().any(|s| s.kind == SurfaceKind::Floor) {
            return;
        }
        let (dt, scale) = (safe_dt(dt), safe_scale(scale));
        self.visual_scale = scale;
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
                self.vx = 0.0;
                self.fall_start_y = self.y;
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
                    Action::Portal if route.elapsed >= route.duration * 0.5 => {
                        self.x = aim_x;
                        self.y = f64::from(target.y);
                        // 中点已经站到目标窗沿上：挂靠也一起换过去，否则下一帧旧窗沿
                        // 够不着新坐标，会被当成“落脚点丢了”，传送半途判失败掉下去
                        self.support = Some(Support {
                            kind: target.kind,
                            id: target.id.clone(),
                            left: target.origin_left,
                        });
                    }
                    Action::Jump if self.jump_windup > 0.0 => {
                        // 还在下蹲蓄力，不往前走，也不算进飞行时间
                        route.elapsed -= dt;
                    }
                    Action::Jump => {
                        let step_x = self.vx * dt;
                        if (aim_x - self.x).abs() <= step_x.abs() && self.vy > 0.0 {
                            self.x = aim_x;
                        } else {
                            self.x += step_x;
                        }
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
                    self.fall_start_y = self.y;
                    Phase::Fall
                };
            }
        }

        if self.phase == Phase::Fall && self.route.is_none() && self.vx != 0.0 {
            self.fly_sideways(surfaces, dt, scale);
        }
        let winding_up = self.phase == Phase::Jump && self.jump_windup > 0.0;
        if winding_up {
            // 下蹲蓄力：原地不动，等腿弯下去再弹起来
            self.jump_windup = (self.jump_windup - dt).max(0.0);
        }
        if matches!(self.phase, Phase::Jump | Phase::Fall) && !winding_up {
            self.fall_start_y = self.fall_start_y.min(self.y);
            self.vy += 1900.0 * scale * dt;
            let next_y = self.y + self.vy * dt;
            if let Some(index) = self.find_landing(surfaces, next_y) {
                let surface = &surfaces[index];
                let ok = self
                    .route
                    .as_ref()
                    .is_some_and(|route| route.target_id == surface.id);
                let drop_dist = (f64::from(surface.y) - self.fall_start_y).max(0.0);
                let fall_impact = if drop_dist < 60.0 * scale {
                    0
                } else {
                    (self.vy / (19.0 * scale)).clamp(12.0, 100.0) as u8
                };
                // 被横着甩出去时，就算落差很小也要踉跄几步把横向速度卸掉，不能瞬间钉在原地
                let slide_impact =
                    if self.route.is_none() && self.vx.abs() > FLING_STUMBLE_VX * scale {
                        (self.vx.abs() / (19.0 * scale)).clamp(12.0, 60.0) as u8
                    } else {
                        0
                    };
                let impact = fall_impact.max(slide_impact);
                self.land(surface, impact);
                self.finish(if ok {
                    Outcome::Arrived
                } else {
                    Outcome::Blocked
                });
            } else {
                self.y = next_y;
                if self.phase == Phase::Fall && self.route.is_none() {
                    self.stop_at_ceiling(surfaces, scale);
                }
                // 掉到脚下这块屏的底边以下就接回来。先看脚下这一列的屏幕，再看离得最近的：
                // 旁边那块屏更低时，以前要一直掉到它的底边才接，中间那段时间小黑是看不见的；
                // 两块屏上下摆时，以前还可能被接到上面那块屏去。
                let mut floors: Vec<&Surface> = surfaces
                    .iter()
                    .filter(|s| s.kind == SurfaceKind::Floor)
                    .collect();
                if floors.iter().any(|s| s.contains(self.x)) {
                    floors.retain(|s| s.contains(self.x));
                }
                if let Some(bottom) = floors.iter().map(|s| s.y).max() {
                    if self.y > f64::from(bottom) + 60.0 * scale {
                        if let Some(floor) = nearest(&floors, (self.x, self.y), |s| Screen {
                            left: s.left,
                            top: s.monitor_top,
                            right: s.right,
                            bottom: s.y,
                        }) {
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
        let (dt, scale) = (safe_dt(dt), safe_scale(scale));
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
        let (min_visit, max_visit) = self.patrol_config.visit_interval_bounds();
        self.next_visit = min_visit + self.random() * (max_visit - min_visit);
        let Some(support) = surfaces.iter().find(|s| self.support_id() == Some(&s.id)) else {
            return;
        };
        let choice = self.random();
        self.look_then_sit = choice > 0.23;
        let mut candidates = Vec::new();
        let (climb_rise_max, climb_reach_max) = self.patrol_config.climb_limits();
        let jump_reach_max = self.patrol_config.jump_reach_limit();
        for target in surfaces
            .iter()
            .filter(|s| s.id != support.id && s.kind != SurfaceKind::Icon)
        {
            if !self.patrol_config.window_interaction {
                continue;
            }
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
            let action = if rise > 55.0 && rise < climb_rise_max && reach < climb_reach_max {
                Action::Climb
            } else if rise < -30.0 && reach < jump_reach_max {
                Action::Jump
            } else if self.patrol_config.roam_range == RoamRange::Wide
                && target.kind == SurfaceKind::Window
                && reach <= 1500.0
            {
                // 全屏漫游模式下，够不着的高窗或远窗允许黑咻空间传送过去落脚
                Action::Portal
            } else {
                continue;
            };
            let x = if matches!(action, Action::Climb | Action::Portal) {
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
        let window_bias = if self.patrol_config.window_interaction {
            match self.patrol_config.roam_range {
                RoamRange::Wide => 0.28,
                RoamRange::Normal => 0.40,
                RoamRange::Compact => 0.55,
            }
        } else {
            1.1
        };
        let planned = if choice > window_bias && !candidates.is_empty() {
            let idx = (self.random() * candidates.len() as f64) as usize;
            candidates.get(idx.min(candidates.len() - 1)).copied()
        } else if choice > 0.12 {
            let (walk_min, walk_max) = self.patrol_config.walk_distance_bounds();
            let direction = if self.random() > 0.5 { 1.0 } else { -1.0 };
            let distance = (walk_min + self.random() * (walk_max - walk_min)) * scale;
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
    fn jump_crouches_in_place_before_taking_off() {
        let scene = [floor(), ledge(280, 480)];
        let mut world = World::new(285.0, &scene[0]);
        world.action(Action::Climb, &scene[1], None, 1.0).unwrap();
        advance(&mut world, &scene, 140);
        let (x0, y0) = (world.x, world.y);
        world
            .action(Action::Jump, &scene[0], Some(200.0), 1.0)
            .unwrap();
        // 前 0.1 秒还在原地下蹲：不动、不报腾空速度、不报横向漂移
        advance(&mut world, &scene, 6);
        assert_eq!(world.phase, Phase::Jump);
        assert_eq!((world.x, world.y), (x0, y0));
        assert_eq!(world.event().air_speed, 0);
        assert_eq!(world.event().drift, 0);
        // 蓄力结束后才离地
        advance(&mut world, &scene, 8);
        assert!(world.y < y0, "should be rising after the crouch");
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
        advance(&mut world, &scene, 15);
        assert_eq!(world.phase, Phase::Jump);
        assert!(
            world.event().drift < 0,
            "jumping left should report leftward drift"
        );
        advance(&mut world, &scene, 80);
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

    #[test]
    fn ambient_patrol_respects_frequency_range_and_window_interaction() {
        let floor = floor();
        let surfaces = [floor.clone()];
        let mut world = World::new(700.0, &floor);
        assert!((world.next_visit - 122.0).abs() < 1e-9);

        // 默认安静（120~240 秒）：前 120 秒内不应触发自主巡逻
        for _ in 0..(120 * 60) {
            world.step(&surfaces, 1.0 / 60.0, 1.0);
            world.patrol(&surfaces, 1.0 / 60.0, 1.0);
        }
        assert_eq!(world.phase, Phase::Idle);
        assert!(world.route.is_none());

        // 跨越 122 秒阈值后的半秒内应触发一次巡逻或观察（不会提前走完 1.25s 回 Idle），且下次间隔落在 [120, 240] 秒
        for _ in 0..(2 * 60 + 30) {
            world.step(&surfaces, 1.0 / 60.0, 1.0);
            world.patrol(&surfaces, 1.0 / 60.0, 1.0);
        }
        assert_ne!(world.phase, Phase::Idle);
        assert!((120.0..=240.0).contains(&world.next_visit));

        // 三档频率的下次间隔均严格落在区间内
        for (freq, lo, hi) in [
            (RoamFrequency::High, 15.0, 35.0),
            (RoamFrequency::Medium, 45.0, 90.0),
            (RoamFrequency::Low, 120.0, 240.0),
        ] {
            world.set_patrol_config(PatrolConfig {
                roam_range: RoamRange::Wide,
                roam_frequency: freq,
                window_interaction: true,
            });
            for _ in 0..25 {
                world.route = None;
                world.phase = Phase::Idle;
                world.idle = world.next_visit;
                world.patrol(&surfaces, 0.016, 1.0);
                assert!((lo..=hi).contains(&world.next_visit));
            }
        }

        // 关闭窗口互动时，即使存在可攀爬窗口，小黑也不会主动上窗
        let with_window = [floor.clone(), ledge(620, 520)];
        world.set_patrol_config(PatrolConfig {
            roam_range: RoamRange::Wide,
            roam_frequency: RoamFrequency::High,
            window_interaction: false,
        });
        for _ in 0..40 {
            world.route = None;
            world.phase = Phase::Idle;
            world.idle = world.next_visit;
            world.patrol(&with_window, 0.016, 1.0);
            assert!(
                !matches!(world.phase, Phase::Climb | Phase::Jump | Phase::Portal),
                "关闭窗口互动后不应主动跳爬或传送至窗口"
            );
        }
    }

    #[test]
    fn short_drop_below_60px_lands_without_stumble_or_impact() {
        let mut world = World::new(400.0, &floor());
        let surfaces = [floor()];
        // floor y=900，从 855.0（仅 45px 高度）松手下落
        world.drag_to(400.0, 855.0);
        world.release();
        advance(&mut world, &surfaces, 30);

        assert_eq!(world.y, 900.0);
        assert_eq!(world.event().impact, 0);
        assert_ne!(world.phase, Phase::Stumble);
    }

    #[test]
    fn portal_duration_matches_044s_and_shifts_position_at_midpoint() {
        let floor = floor();
        let target = ledge(600, 460);
        let surfaces = [floor.clone(), target.clone()];
        let mut world = World::new(200.0, &floor);

        let id = world
            .action(Action::Portal, &target, Some(720.0), 1.0)
            .unwrap();
        assert_eq!(world.phase, Phase::Portal);

        // step() 内部每帧钳位 dt <= 0.05s，分步推进 0.20s（< 0.22s 中点）：仍在起点附近
        for _ in 0..5 {
            world.step(&surfaces, 0.04, 1.0);
        }
        assert_eq!(world.phase, Phase::Portal);
        assert!((world.x - 200.0).abs() < 1e-6);
        assert!((world.y - 900.0).abs() < 1e-6);

        // 累计 0.24s >= 0.22s 中点：坐标瞬移至目标表面且仍处于 Portal 收尾期
        world.step(&surfaces, 0.04, 1.0);
        assert_eq!(world.phase, Phase::Portal);
        assert!((world.x - 720.0).abs() < 1e-6);
        assert!((world.y - 460.0).abs() < 1e-6);

        // 继续推进 6 * 0.04s（累计 0.48s >= 0.44s）：Portal 结束，报告 Arrived
        for _ in 0..6 {
            world.step(&surfaces, 0.04, 1.0);
        }
        assert_ne!(world.phase, Phase::Portal);
        let result = world.event().result.expect("应产出 Portal 到达结果");
        assert_eq!(result.id, id);
        assert!(result.ok);
        assert_eq!(result.outcome, Outcome::Arrived);
    }

    #[test]
    fn portal_between_two_windows_lands_on_the_far_window_and_reports_arrived() {
        // 从一扇窗传送到另一扇不相连的窗：中点换坐标后，旧窗沿不再“丢失”而判失败
        let floor = floor();
        let from = Surface::window("window-a".into(), 100, 600, 500, "A".into());
        let to = Surface::window("window-b".into(), 1000, 1500, 300, "B".into());
        let surfaces = [from.clone(), to.clone(), floor];
        let mut world = World::new(300.0, &from);
        let id = world.action(Action::Portal, &to, Some(1200.0), 1.0).unwrap();
        for _ in 0..6 {
            world.step(&surfaces, 0.04, 1.0);
        }
        assert_eq!(world.phase, Phase::Portal, "传送特效没播完就被打断了");
        assert!((world.x - 1200.0).abs() < 1e-6);
        assert!((world.y - 300.0).abs() < 1e-6);
        for _ in 0..6 {
            world.step(&surfaces, 0.04, 1.0);
        }
        let result = world.event().result.expect("应产出 Portal 结果");
        assert_eq!(result.id, id);
        assert_eq!(result.outcome, Outcome::Arrived);
        assert_eq!(world.support_id(), Some("window-b"));
        assert!((world.y - 300.0).abs() < 1e-6);
    }

    #[test]
    fn invalid_frame_timing_or_scale_never_poisons_the_position() {
        let floor = floor();
        let surfaces = [floor.clone()];
        let mut world = World::new(400.0, &floor);
        world.drag_to(400.0, 300.0);
        world.release();
        for (dt, scale) in [
            (f64::NAN, 1.0),
            (f64::INFINITY, 1.0),
            (1.0 / 60.0, f64::NAN),
            (1.0 / 60.0, 0.0),
            (1.0 / 60.0, -2.0),
        ] {
            world.step(&surfaces, dt, scale);
            world.patrol(&surfaces, dt, scale);
            assert!(world.x.is_finite() && world.y.is_finite(), "dt={dt} scale={scale}");
            assert!(world.vx.is_finite() && world.vy.is_finite());
        }
        advance(&mut world, &surfaces, 240);
        assert!((world.y - 900.0).abs() < 1e-6);
        world.drag_move(500.0, 400.0, 1.0 / 60.0, 1.0);
        world.drag_move(520.0, 400.0, f64::NAN, f64::NAN);
        world.release();
        advance(&mut world, &surfaces, 240);
        assert!(world.x.is_finite() && (world.y - 900.0).abs() < 1e-6);
    }

    fn drag_path(world: &mut World, points: &[(f64, f64)]) {
        for &(x, y) in points {
            world.drag_move(x, y, 1.0 / 60.0, 1.0);
        }
    }

    #[test]
    fn quick_flick_throws_the_pet_sideways_before_it_lands() {
        let mut world = World::new(400.0, &floor());
        let path: Vec<_> = (0..10).map(|i| (400.0 + 12.0 * i as f64, 500.0)).collect();
        drag_path(&mut world, &path);
        assert!(
            world.event().drift > 30,
            "drag drift {}",
            world.event().drift
        );
        world.release();
        assert!(
            world.vx > 300.0,
            "should keep the flick speed, got {}",
            world.vx
        );
        assert_eq!(world.event().facing, 1);
        let released_x = world.x;
        advance(&mut world, &[floor()], 90);
        assert_eq!(world.y, 900.0);
        assert!(world.x > released_x + 100.0, "landed at {}", world.x);
        assert_eq!(world.vx, 0.0);
    }

    #[test]
    fn holding_still_before_release_drops_straight_down() {
        let mut world = World::new(400.0, &floor());
        let mut path: Vec<_> = (0..10).map(|i| (400.0 + 12.0 * i as f64, 500.0)).collect();
        path.extend(std::iter::repeat_n((508.0, 500.0), 20));
        drag_path(&mut world, &path);
        world.release();
        assert_eq!(world.vx, 0.0);
        advance(&mut world, &[floor()], 90);
        assert_eq!(world.x, 508.0);
    }

    #[test]
    fn hard_throw_bounces_off_the_screen_edge_and_stays_inside() {
        let mut world = World::new(1400.0, &floor());
        let path: Vec<_> = (0..8).map(|i| (1400.0 + 40.0 * i as f64, 300.0)).collect();
        drag_path(&mut world, &path);
        world.release();
        let mut last_air_x = world.x;
        let mut bounced = false;
        for _ in 0..120 {
            world.step(&[floor()], 1.0 / 60.0, 1.0);
            assert!(
                world.x <= 1600.0 - 113.0 + 1e-9,
                "left the screen at {}",
                world.x
            );
            if world.phase == Phase::Fall {
                last_air_x = world.x;
                bounced |= world.vx < 0.0;
            }
        }
        assert!(bounced, "should bounce back off the right edge");
        assert_eq!(world.y, 900.0);
        // 落地后不会被地面边距再吸回去一截（只差落地那一帧本身的飞行距离）
        assert!(
            (world.x - last_air_x).abs() < 20.0,
            "{} vs {}",
            world.x,
            last_air_x
        );
    }

    #[test]
    fn upward_throw_stops_at_the_top_of_the_screen() {
        let mut world = World::new(800.0, &floor());
        let path: Vec<_> = (0..8)
            .map(|i| (800.0 + 10.0 * i as f64, 400.0 - 18.0 * i as f64))
            .collect();
        drag_path(&mut world, &path);
        world.release();
        assert!(world.vy < 0.0);
        let mut highest = world.y;
        for _ in 0..150 {
            world.step(&[floor()], 1.0 / 60.0, 1.0);
            highest = highest.min(world.y);
        }
        assert!(highest >= 248.0 - 1e-9, "flew above the screen: {highest}");
        assert_eq!(world.y, 900.0);
    }

    #[test]
    fn ceiling_leaves_room_for_a_bigger_pet() {
        let throw = |pet_scale: f64| {
            let mut world = World::new(800.0, &floor());
            world.set_pet_scale(pet_scale);
            let path: Vec<_> = (0..8)
                .map(|i| (800.0 + 10.0 * i as f64, 400.0 - 18.0 * i as f64))
                .collect();
            drag_path(&mut world, &path);
            world.release();
            // 松手后的第二帧起算（第一帧还在松手的位置）
            world.step(&[floor()], 1.0 / 60.0, 1.0);
            let mut highest = f64::INFINITY;
            for _ in 0..150 {
                world.step(&[floor()], 1.0 / 60.0, 1.0);
                highest = highest.min(world.y);
            }
            highest
        };
        // 145% 时脚底至少离屏幕顶 248 × 1.45 px，头不会被甩出屏幕
        assert!(throw(1.45) >= 248.0 * 1.45 - 1e-9);
        let (small, big) = (throw(0.5), throw(1.45));
        assert!(small < big, "{small} vs {big}");
    }

    #[test]
    fn misaligned_monitors_use_the_ceiling_of_the_screen_under_the_pet() {
        // 左屏 0..1920，顶在 0；右屏 1920..3840，比左屏低 400px（顶在 400）
        let left = Surface::floor("floor:left".into(), 0, 1920, 1040, 0);
        let right = Surface::floor("floor:right".into(), 1920, 3840, 1440, 400);
        let surfaces = vec![left.clone(), right.clone()];
        let mut world = World::new(2600.0, &right);
        let path: Vec<_> = (0..8)
            .map(|i| (2600.0 + 10.0 * i as f64, 800.0 - 18.0 * i as f64))
            .collect();
        drag_path(&mut world, &path);
        world.release();
        assert!(world.vy < 0.0);
        let mut min_y = f64::MAX;
        for _ in 0..240 {
            world.step(&surfaces, 1.0 / 60.0, 1.0);
            min_y = min_y.min(world.y);
        }
        assert!(
            min_y >= 400.0 + PET_HEIGHT_PX - 0.5,
            "在右边那块较低的屏上，头不能高过它的屏幕顶：min_y={min_y}"
        );
    }

    fn monitor(left: i32, top: i32, width: i32, height: i32) -> Surface {
        // 任务栏在底部、48px 高
        Surface::floor(
            format!("floor-{left}-{top}"),
            left,
            left + width,
            top + height - 48,
            top,
        )
    }

    fn screen(left: i32, top: i32, width: i32, height: i32) -> Screen {
        Screen {
            left,
            top,
            right: left + width,
            bottom: top + height,
        }
    }

    #[test]
    fn stands_on_secondary_monitors_left_of_or_above_the_main_one() {
        // 主屏、左边一块竖屏（负 x）、上面一块（负 y）
        let screens = [
            monitor(0, 0, 1920, 1080),
            monitor(-1080, -400, 1080, 1920),
            monitor(0, -1440, 2560, 1440),
        ];
        for (x, y, id, floor_y) in [
            (-500.0, 300.0, "floor--1080--400", 1472.0),
            (900.0, -600.0, "floor-0--1440", -48.0),
            (900.0, 300.0, "floor-0-0", 1032.0),
        ] {
            let mut world = World::new(900.0, &screens[0]);
            world.drag_to(x, y);
            world.release();
            advance(&mut world, &screens, 120);
            assert_eq!(world.support_id(), Some(id));
            assert_eq!((world.x, world.y), (x, floor_y));
        }
    }

    #[test]
    fn dropped_on_the_taskbar_comes_back_to_the_same_screen_right_away() {
        // 笔记本在下、外接屏在上（外接屏排在前面）：在笔记本任务栏上松手，不能跑到外接屏上
        let external = monitor(0, -1440, 2560, 1440);
        let laptop = monitor(0, 0, 1920, 1080);
        let mut world = World::new(900.0, &laptop);
        world.drag_to(900.0, 1100.0);
        world.release();
        advance(&mut world, &[external, laptop], 20);
        assert_eq!(world.support_id(), Some("floor-0-0"));
        assert_eq!(world.y, 1032.0);

        // 旁边那块屏更低：不能一直掉到旁边那块的底边才接回来
        let short = monitor(0, 0, 1920, 1080);
        let tall = monitor(1920, 0, 1440, 2560);
        let mut world = World::new(900.0, &short);
        world.drag_to(900.0, 1060.0);
        world.release();
        let scene = [short, tall];
        let mut lowest = world.y;
        for _ in 0..60 {
            world.step(&scene, 1.0 / 60.0, 1.0);
            lowest = lowest.max(world.y);
        }
        assert_eq!(world.support_id(), Some("floor-0-0"));
        assert!(lowest <= 1032.0 + 60.0, "掉出屏幕太多：{lowest}");
    }

    #[test]
    fn throw_does_not_fly_into_the_gap_beside_a_narrower_lower_screen() {
        // 上面的外接屏宽 2560，下面的笔记本宽 1920：x 在 1920..2560 的下半部分没有屏幕
        let screens = [monitor(0, -1440, 2560, 1440), monitor(0, 0, 1920, 1080)];
        let mut world = World::new(1500.0, &screens[1]);
        let path: Vec<_> = (0..8)
            .map(|i| (1500.0 + 40.0 * f64::from(i), 700.0 - 6.0 * f64::from(i)))
            .collect();
        drag_path(&mut world, &path);
        world.release();
        assert!(world.vx > 600.0);
        for _ in 0..240 {
            world.step(&screens, 1.0 / 60.0, 1.0);
            assert!(world.x < 1920.0, "飞到没有屏幕的地方：x={}", world.x);
        }
        assert_eq!(world.support_id(), Some("floor-0-0"));
    }

    #[test]
    fn throw_still_crosses_between_screens_side_by_side() {
        // 右边那块的任务栏在左侧：两个工作区之间隔着 60px，照样能飞过去
        let mut right = monitor(1980, 0, 1860, 1080);
        right.monitor_top = 0;
        let screens = [monitor(0, 0, 1920, 1080), right];
        let mut world = World::new(1500.0, &screens[0]);
        let path: Vec<_> = (0..8)
            .map(|i| (1500.0 + 40.0 * f64::from(i), 500.0 - 12.0 * f64::from(i)))
            .collect();
        drag_path(&mut world, &path);
        world.release();
        advance(&mut world, &screens, 240);
        assert_eq!(world.support_id(), Some("floor-1980-0"));
    }

    #[test]
    fn unplugging_a_screen_or_shrinking_it_brings_the_pet_back_into_view() {
        let main = monitor(0, 0, 1920, 1080);
        let side = monitor(-2560, 0, 2560, 1440);
        let mut world = World::new(-1500.0, &side);
        // 拔掉副屏
        advance(&mut world, std::slice::from_ref(&main), 90);
        assert_eq!(world.support_id(), Some("floor-0-0"));
        assert!((0.0..1920.0).contains(&world.x));
        assert_eq!(world.y, 1032.0);
        // 分辨率改小：右边和底边都缩了
        let mut world = World::new(1700.0, &main);
        advance(&mut world, &[monitor(0, 0, 1280, 720)], 10);
        assert!((0.0..1280.0).contains(&world.x));
        assert_eq!(world.y, 672.0);
        // 任务栏从底部挪到顶部，再挪到左侧：始终站在新的底边上
        let mut world = World::new(800.0, &main);
        let top_bar = Surface::floor("floor-0-48".into(), 0, 1920, 1080, 48);
        advance(&mut world, &[top_bar], 60);
        assert_eq!((world.x, world.y), (800.0, 1080.0));
        let left_bar = Surface::floor("floor-62-0".into(), 62, 1920, 1080, 0);
        advance(&mut world, &[left_bar], 60);
        assert_eq!((world.x, world.y), (800.0, 1080.0));
        assert_eq!(world.phase, Phase::Idle);
    }

    #[test]
    fn losing_every_screen_for_a_moment_leaves_the_pet_in_place() {
        // 睡眠唤醒时显示器列表可能短暂为空，桌面图标还在列表里
        let main = monitor(0, 0, 1920, 1080);
        let mut world = World::new(800.0, &main);
        let mut icon = ledge(700, 500);
        icon.kind = SurfaceKind::Icon;
        advance(&mut world, &[icon], 300);
        assert_eq!((world.x, world.y), (800.0, 1032.0));
        assert_eq!(world.phase, Phase::Idle);
        // 睡了一整晚：第一帧间隔是几小时，也只推进一小步
        world.step(std::slice::from_ref(&main), 28_800.0, 1.0);
        world.patrol(std::slice::from_ref(&main), 28_800.0, 1.0);
        assert_eq!((world.x, world.y), (800.0, 1032.0));
        assert_eq!(world.phase, Phase::Idle);
    }

    #[test]
    fn grip_keeps_the_grabbed_spot_under_the_pointer_on_one_screen() {
        let screens = [screen(-2880, 0, 2880, 1800)];
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let size = (360.0 * scale, 440.0 * scale);
            let mut grip = DragGrip::new((200.0, 150.0));
            let (x, y) = grip.feet((-900.0, 700.0), size, scale, &screens);
            // 窗口左上角 + 抓握点 = 指针
            let (left, top) = (x - size.0 * 0.5, y - size.1 * FEET_RATIO);
            assert!((left + 200.0 * scale + 900.0).abs() < 1e-9);
            assert!((top + 150.0 * scale - 700.0).abs() < 1e-9);
        }
    }

    /// 把窗口拖过两块缩放不同的屏幕：窗口中心在哪块屏，系统就按哪块屏的缩放改窗口大小。
    fn drag_across(grip: &mut DragGrip, path: impl Iterator<Item = (f64, f64)>) -> usize {
        let screens = [screen(0, 0, 1920, 1080), screen(1920, 0, 2880, 1800)];
        let mut scale = 1.0;
        let mut flips = 0;
        for cursor in path {
            // 指针停在同一个地方时也要稳定，所以每个位置多跑几帧
            for _ in 0..4 {
                let size = (360.0 * scale, 440.0 * scale);
                let (x, _) = grip.feet(cursor, size, scale, &screens);
                let next = if x < 1920.0 { 1.0 } else { 1.5 };
                if next != scale {
                    flips += 1;
                    scale = next;
                }
            }
        }
        flips
    }

    #[test]
    fn dragging_across_screens_with_different_scaling_never_flickers() {
        for anchor_x in [20.0, 100.0, 180.0, 260.0, 340.0] {
            let mut grip = DragGrip::new((anchor_x, 120.0));
            let there = (1500..2500).map(|x| (f64::from(x), 500.0));
            assert_eq!(drag_across(&mut grip, there), 1, "抓握点 {anchor_x}");
            // 过去以后抓握点按新缩放换算回来，手还抓在原来的部位
            let (x, _) = grip.feet(
                (3000.0, 500.0),
                (540.0, 660.0),
                1.5,
                &[screen(0, 0, 1920, 1080), screen(1920, 0, 2880, 1800)],
            );
            assert!((x - 270.0 + anchor_x * 1.5 - 3000.0).abs() < 1e-9);
            // 慢慢拖过去再拖回来，也只变两次
            let mut grip = DragGrip::new((anchor_x, 120.0));
            let back = (1500..2500).chain((1500..2500).rev());
            assert_eq!(
                drag_across(&mut grip, back.map(|x| (f64::from(x), 500.0))),
                2,
                "抓握点 {anchor_x}"
            );
        }
    }

    #[test]
    fn dragging_down_from_an_external_screen_to_a_laptop_never_flickers() {
        // 外接屏在上（100%），笔记本在下（150%）；抓着头顶或脚都一样只变一次
        let screens = [screen(0, -1440, 2560, 1440), screen(0, 0, 2880, 1800)];
        for anchor_y in [30.0, 220.0, 400.0] {
            let mut grip = DragGrip::new((180.0, anchor_y));
            let (mut scale, mut flips) = (1.0, 0);
            for y in -600..600 {
                for _ in 0..4 {
                    let size = (360.0 * scale, 440.0 * scale);
                    let (_, feet) = grip.feet((900.0, f64::from(y)), size, scale, &screens);
                    let center = feet - size.1 * (FEET_RATIO - 0.5);
                    let next = if center < 0.0 { 1.0 } else { 1.5 };
                    if next != scale {
                        flips += 1;
                        scale = next;
                    }
                }
            }
            assert_eq!(flips, 1, "抓握点 {anchor_y}");
        }
    }

    #[test]
    fn sideways_throw_from_low_height_stumbles_to_shed_speed() {
        let mut world = World::new(400.0, &floor());
        let path: Vec<_> = (0..10).map(|i| (400.0 + 14.0 * i as f64, 870.0)).collect();
        drag_path(&mut world, &path);
        world.release();
        let mut saw_stumble = false;
        for _ in 0..30 {
            world.step(&[floor()], 1.0 / 60.0, 1.0);
            if world.phase == Phase::Stumble {
                saw_stumble = true;
                assert!(world.event().impact <= 60);
                assert_eq!(world.event().facing, 1);
            }
        }
        assert!(saw_stumble);
    }

    #[test]
    fn gentle_low_drop_still_lands_softly() {
        let mut world = World::new(400.0, &floor());
        drag_path(
            &mut world,
            &[(400.0, 870.0), (402.0, 870.0), (403.0, 870.0)],
        );
        world.release();
        for _ in 0..30 {
            world.step(&[floor()], 1.0 / 60.0, 1.0);
            assert_ne!(world.phase, Phase::Stumble);
        }
        assert_eq!(world.y, 900.0);
    }
}
