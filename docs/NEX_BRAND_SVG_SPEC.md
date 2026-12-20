# Nex 系列产品 SVG 标识母版规范（体系一：极客切角光轨）

本规范用于统一所有 `Nex*` 个人项目的网站 Favicon 与品牌图标，在保持强烈家族识别度的同时，让每个项目通过中央图形与主题色快速区分。

---

## 一、核心原则

1. **固定 Nex 家族骨架（不可更改）**
   - 画布：`viewBox="0 0 64 64"`
   - 底板：深墨黑圆角方盾 `rect(x=1, y=1, width=62, height=62, rx=15)`，填充 `#0F172A`，细描边 `#1E293B`（`stroke-width="2"`），保证在浅色与深色浏览器标签页中边缘都清晰。
   - 家族基因：左上角 45° 切角光轨 `M12 20L20 12`（`stroke-width="3.6"`, `stroke-linecap="round"`），颜色与该项目主色一致。
2. **中央图形原则：功能语义优先，字母标识兜底**
   - 不强制所有项目都用首字母，也不强制都用纯图标；
   - 优先使用一眼能表达核心功能的极简几何符号（如终端 `>_`、代理双向转发、订阅循环续费）；
   - 当功能抽象难以图形化时，直接用项目特征字母（或“字母 + 语义元素”融合）兜底；
   - 视觉安全区控制在 `x: 17..47, y: 17..49`，主线条粗细建议 `4.8–5.8`，端点统一 `stroke-linecap="round"`、`stroke-linejoin="round"`，确保缩至 `16×16` Favicon 依然锐利不糊。

---

## 二、空白可复用母版

新建任意 `Nex*` 项目时，复制以下模板并替换 `{{PRIMARY_COLOR}}`、可选渐变 `{{SECONDARY_COLOR}}` 以及中央图形即可：

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <defs>
    <linearGradient id="nex-accent" x1="16" y1="16" x2="48" y2="52" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="{{PRIMARY_COLOR}}"/>
      <stop offset="100%" stop-color="{{SECONDARY_COLOR}}"/>
    </linearGradient>
  </defs>
  <!-- 固定 Nex 家族骨架 -->
  <rect x="1" y="1" width="62" height="62" rx="15" fill="#0F172A" stroke="#1E293B" stroke-width="2"/>
  <path d="M12 20L20 12" stroke="{{PRIMARY_COLOR}}" stroke-width="3.6" stroke-linecap="round"/>
  <!-- 中央项目核心图形（安全区 17..47 × 17..49） -->
  <!-- 在此放置功能语义图形或字母兜底图形 -->
</svg>
```

---

## 三、推荐家族色板规划

| 项目 | 主题语义 | 主色（光轨/高亮） | 辅助/渐变尾色 | 中央图形思路 |
|---|---|---|---|---|
| **NexSub** | 订阅 / 周期续费 / 合租 | `#38BDF8`（天蓝） | `#6366F1`（靛蓝） | 循环箭头 + `S` 融合（已启用） |
| **NexVia** | 导航 / 路径 / 入口 | `#10B981`（翠绿） | `#6EE7B7`（薄荷） | 航标 / 路径 `V` |
| **NexProxy** | 代理 / 隧道 / 转发 | `#A855F7`（紫罗兰） | `#C084FC`（浅紫） | 双向穿透转发箭头 |
| **NexShell** | 终端 / SSH / CLI | `#F59E0B`（琥珀橙） | `#FCD34D`（暖黄） | `>_` 终端提示符 |
| *预留（安全/鉴权类）* | 密钥 / 守护 | `#F43F5E`（玫红） | `#FB7185` | 盾牌 / 钥匙 |
| *预留（数据/存储类）* | 同步 / 备份 / 网盘 | `#14B8A6`（青绿） | `#2DD4BF` | 叠层圆柱 / 同步环 |

---

## 四、已设计家族成员参考源码

### 1. NexSub（当前项目 `public/favicon.svg`）
```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <defs>
    <linearGradient id="nexsub-accent" x1="16" y1="16" x2="48" y2="52" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#38BDF8"/>
      <stop offset="100%" stop-color="#6366F1"/>
    </linearGradient>
  </defs>
  <rect x="1" y="1" width="62" height="62" rx="15" fill="#0F172A" stroke="#1E293B" stroke-width="2"/>
  <path d="M12 20L20 12" stroke="#38BDF8" stroke-width="3.6" stroke-linecap="round"/>
  <path d="M43 24C40.8 20.2 36.8 18.2 32 18.2C25.8 18.2 21.2 21.6 21.2 26.2C21.2 30.8 25.2 32.8 32 34.1C38.8 35.4 43.2 37.5 43.2 42.4C43.2 47.2 38.4 50.6 31.8 50.6C26.4 50.6 22.2 48.4 20 44.2" stroke="url(#nexsub-accent)" stroke-width="5.6" stroke-linecap="round"/>
  <path d="M40 18.5L45.2 24.4L37.8 25.4" stroke="#38BDF8" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
```

### 2. NexVia（参考）
```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <rect x="1" y="1" width="62" height="62" rx="15" fill="#0F172A" stroke="#1E293B" stroke-width="2"/>
  <path d="M12 20L20 12" stroke="#10B981" stroke-width="3.6" stroke-linecap="round"/>
  <path d="M20 22L32 48L44 22" stroke="#10B981" stroke-width="5.6" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="32" cy="22" r="3.5" fill="#6EE7B7"/>
</svg>
```

### 3. NexProxy（参考）
```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <rect x="1" y="1" width="62" height="62" rx="15" fill="#0F172A" stroke="#1E293B" stroke-width="2"/>
  <path d="M12 20L20 12" stroke="#A855F7" stroke-width="3.6" stroke-linecap="round"/>
  <path d="M19 27H45M37 19L45 27L37 35" stroke="#A855F7" stroke-width="4.8" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M45 41H19M27 33L19 41L27 49" stroke="#C084FC" stroke-width="4.8" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
```

### 4. NexShell（参考）
```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <rect x="1" y="1" width="62" height="62" rx="15" fill="#0F172A" stroke="#1E293B" stroke-width="2"/>
  <path d="M12 20L20 12" stroke="#F59E0B" stroke-width="3.6" stroke-linecap="round"/>
  <path d="M19 24L30 33L19 42" stroke="#F59E0B" stroke-width="5.4" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M33 42H46" stroke="#FCD34D" stroke-width="5.4" stroke-linecap="round"/>
</svg>
```
