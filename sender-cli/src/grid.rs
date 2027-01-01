// 与 shared/manifest.ts 的布局编号一致。每格使用同一版本、静区和字符模式。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(u8)]
pub enum Grid {
    #[default]
    Single = 0,
    Pair = 1,
    Triple = 2,
    Quad = 3,
    Six = 4,
}

impl Grid {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.to_ascii_lowercase().as_str() {
            "1x1" => Ok(Self::Single),
            "1x2" => Ok(Self::Pair),
            "1x3" => Ok(Self::Triple),
            "2x2" => Ok(Self::Quad),
            "2x3" => Ok(Self::Six),
            _ => Err("--grid 需要 1x1、1x2、1x3、2x2 或 2x3".into()),
        }
    }

    pub fn shape(self) -> (u32, u32) {
        match self {
            Self::Single => (1, 1),
            Self::Pair => (1, 2),
            Self::Triple => (1, 3),
            Self::Quad => (2, 2),
            Self::Six => (2, 3),
        }
    }

    pub fn count(self) -> u32 {
        let (rows, cols) = self.shape();
        rows * cols
    }

    pub fn max_version(self) -> u32 {
        match self {
            Self::Single => 40,
            Self::Pair | Self::Triple => 20,
            Self::Quad | Self::Six => 15,
        }
    }

    pub fn base(self, seq: u32) -> u32 {
        seq - seq % self.count()
    }

    // 两格之间留两列或一行白边。使用终端字符数，不能按 UTF-8 字节数补空格。
    pub fn dimensions(self, (width, height): (usize, usize)) -> (usize, usize) {
        let (rows, cols) = self.shape();
        (
            (width + 2) * cols as usize - 2,
            (height + 1) * rows as usize - 1,
        )
    }

    pub fn render(
        self,
        base: u32,
        mut draw: impl FnMut(u32) -> Result<String, String>,
    ) -> Result<String, String> {
        if self == Self::Single {
            return draw(base);
        }
        let (rows, cols) = self.shape();
        let mut out = String::new();
        for row in 0..rows {
            let codes = (0..cols)
                .map(|col| draw(base.wrapping_add(row * cols + col)))
                .collect::<Result<Vec<_>, _>>()?;
            let mut lines: Vec<_> = codes.iter().map(|s| s.lines()).collect();
            if row != 0 {
                let width = codes[0].lines().next().unwrap_or_default().chars().count();
                out.push_str(&" ".repeat(self.dimensions((width, 0)).0));
                out.push('\n');
            }
            for _ in 0..codes[0].lines().count() {
                for (i, code) in lines.iter_mut().enumerate() {
                    if i > 0 {
                        out.push_str("  ");
                    }
                    out.push_str(code.next().ok_or("网格中的二维码高度不一致")?);
                }
                out.push('\n');
            }
        }
        Ok(out)
    }
}
