import type { LocalIconKey } from "../../shared/api";

export const LOCAL_ICON_KEYS: readonly LocalIconKey[] = [
  "film",
  "music",
  "bot",
  "briefcase",
  "cloud",
  "globe",
  "link",
  "key-round",
  "gamepad-2",
  "package",
] as const;

export function isLocalIconKey(value: string): value is LocalIconKey {
  return (LOCAL_ICON_KEYS as readonly string[]).includes(value);
}

/**
 * Resolve effective local icon key per D202 / D278:
 * platform icon -> category icon -> "package" (Other).
 */
export function resolvePlatformIconKey(
  platformIconKey: string | null | undefined,
  categoryIconKey: string | null | undefined,
): LocalIconKey {
  if (platformIconKey && isLocalIconKey(platformIconKey)) {
    return platformIconKey;
  }
  if (categoryIconKey && isLocalIconKey(categoryIconKey)) {
    return categoryIconKey;
  }
  return "package";
}

export interface SeedCategoryDef {
  id: string;
  seedKey: string;
  name: string;
  iconKey: LocalIconKey;
  sortOrder: number;
}

export interface SeedPlatformDef {
  id: string;
  seedKey: string;
  name: string;
  categoryId: string;
  iconKey: LocalIconKey | null;
  sortOrder: number;
}

export interface SeedCurrencyDef {
  code: string;
  seedKey: string;
  name: string;
  symbol: string;
  minorUnits: 0 | 2 | 3;
  sortOrder: number;
  isActive: boolean;
}

export interface SeedRegionDef {
  id: string;
  seedKey: string;
  code: string;
  name: string;
  sortOrder: number;
}

// D202: 10 default categories with local icons
export const DEFAULT_CATEGORIES: readonly SeedCategoryDef[] = [
  { id: "cat_entertainment", seedKey: "entertainment", name: "影音娱乐", iconKey: "film", sortOrder: 10 },
  { id: "cat_music", seedKey: "music", name: "音乐服务", iconKey: "music", sortOrder: 20 },
  { id: "cat_ai_tools", seedKey: "ai_tools", name: "AI 工具", iconKey: "bot", sortOrder: 30 },
  { id: "cat_productivity", seedKey: "productivity", name: "办公效率", iconKey: "briefcase", sortOrder: 40 },
  { id: "cat_cloud_storage", seedKey: "cloud_storage", name: "云存储", iconKey: "cloud", sortOrder: 50 },
  { id: "cat_network", seedKey: "network", name: "网络服务", iconKey: "globe", sortOrder: 60 },
  { id: "cat_domains_web", seedKey: "domains_web", name: "域名与网站", iconKey: "link", sortOrder: 70 },
  { id: "cat_software_license", seedKey: "software_license", name: "软件授权", iconKey: "key-round", sortOrder: 80 },
  { id: "cat_gaming", seedKey: "gaming", name: "游戏服务", iconKey: "gamepad-2", sortOrder: 90 },
  { id: "cat_other", seedKey: "other", name: "其他", iconKey: "package", sortOrder: 100 },
] as const;

// D200: 12 preset platforms
export const DEFAULT_PLATFORMS: readonly SeedPlatformDef[] = [
  { id: "plat_youtube", seedKey: "youtube", name: "YouTube", categoryId: "cat_entertainment", iconKey: null, sortOrder: 10 },
  { id: "plat_netflix", seedKey: "netflix", name: "Netflix", categoryId: "cat_entertainment", iconKey: null, sortOrder: 20 },
  { id: "plat_spotify", seedKey: "spotify", name: "Spotify", categoryId: "cat_music", iconKey: null, sortOrder: 30 },
  { id: "plat_chatgpt", seedKey: "chatgpt", name: "ChatGPT", categoryId: "cat_ai_tools", iconKey: null, sortOrder: 40 },
  { id: "plat_apple", seedKey: "apple", name: "Apple", categoryId: "cat_other", iconKey: null, sortOrder: 50 },
  { id: "plat_microsoft", seedKey: "microsoft", name: "Microsoft", categoryId: "cat_productivity", iconKey: null, sortOrder: 60 },
  { id: "plat_google", seedKey: "google", name: "Google", categoryId: "cat_cloud_storage", iconKey: null, sortOrder: 70 },
  { id: "plat_cloudflare", seedKey: "cloudflare", name: "Cloudflare", categoryId: "cat_domains_web", iconKey: null, sortOrder: 80 },
  { id: "plat_disney_plus", seedKey: "disney_plus", name: "Disney+", categoryId: "cat_entertainment", iconKey: null, sortOrder: 90 },
  { id: "plat_hbo_max", seedKey: "hbo_max", name: "HBO Max", categoryId: "cat_entertainment", iconKey: null, sortOrder: 100 },
  { id: "plat_prime_video", seedKey: "prime_video", name: "Prime Video", categoryId: "cat_entertainment", iconKey: null, sortOrder: 110 },
  { id: "plat_hami_video", seedKey: "hami_video", name: "Hami Video", categoryId: "cat_entertainment", iconKey: null, sortOrder: 120 },
] as const;

// D201: 10 active default currencies + common optional ISO currencies (inactive by default)
export const DEFAULT_CURRENCIES: readonly SeedCurrencyDef[] = [
  { code: "CNY", seedKey: "CNY", name: "人民币", symbol: "¥", minorUnits: 2, sortOrder: 10, isActive: true },
  { code: "USD", seedKey: "USD", name: "美元", symbol: "$", minorUnits: 2, sortOrder: 20, isActive: true },
  { code: "HKD", seedKey: "HKD", name: "港元", symbol: "HK$", minorUnits: 2, sortOrder: 30, isActive: true },
  { code: "TWD", seedKey: "TWD", name: "新台币", symbol: "NT$", minorUnits: 2, sortOrder: 40, isActive: true },
  { code: "EUR", seedKey: "EUR", name: "欧元", symbol: "€", minorUnits: 2, sortOrder: 50, isActive: true },
  { code: "TRY", seedKey: "TRY", name: "土耳其里拉", symbol: "₺", minorUnits: 2, sortOrder: 60, isActive: true },
  { code: "PHP", seedKey: "PHP", name: "菲律宾比索", symbol: "₱", minorUnits: 2, sortOrder: 70, isActive: true },
  { code: "IDR", seedKey: "IDR", name: "印尼盾", symbol: "Rp", minorUnits: 2, sortOrder: 80, isActive: true },
  { code: "VND", seedKey: "VND", name: "越南盾", symbol: "₫", minorUnits: 0, sortOrder: 90, isActive: true },
  { code: "INR", seedKey: "INR", name: "印度卢比", symbol: "₹", minorUnits: 2, sortOrder: 100, isActive: true },
  { code: "JPY", seedKey: "JPY", name: "日元", symbol: "¥", minorUnits: 0, sortOrder: 110, isActive: false },
  { code: "GBP", seedKey: "GBP", name: "英镑", symbol: "£", minorUnits: 2, sortOrder: 120, isActive: false },
  { code: "SGD", seedKey: "SGD", name: "新加坡元", symbol: "S$", minorUnits: 2, sortOrder: 130, isActive: false },
  { code: "NGN", seedKey: "NGN", name: "尼日利亚奈拉", symbol: "₦", minorUnits: 2, sortOrder: 140, isActive: false },
] as const;

export const DEFAULT_REGIONS: readonly SeedRegionDef[] = [
  { id: "reg_cn", seedKey: "CN", code: "CN", name: "中国大陆", sortOrder: 10 },
  { id: "reg_hk", seedKey: "HK", code: "HK", name: "中国香港", sortOrder: 20 },
  { id: "reg_tw", seedKey: "TW", code: "TW", name: "中国台湾", sortOrder: 30 },
  { id: "reg_us", seedKey: "US", code: "US", name: "美国", sortOrder: 40 },
  { id: "reg_jp", seedKey: "JP", code: "JP", name: "日本", sortOrder: 50 },
  { id: "reg_sg", seedKey: "SG", code: "SG", name: "新加坡", sortOrder: 60 },
  { id: "reg_tr", seedKey: "TR", code: "TR", name: "土耳其", sortOrder: 70 },
  { id: "reg_in", seedKey: "IN", code: "IN", name: "印度", sortOrder: 80 },
  { id: "reg_id", seedKey: "ID", code: "ID", name: "印度尼西亚", sortOrder: 90 },
  { id: "reg_ph", seedKey: "PH", code: "PH", name: "菲律宾", sortOrder: 100 },
  { id: "reg_vn", seedKey: "VN", code: "VN", name: "越南", sortOrder: 110 },
  { id: "reg_ng", seedKey: "NG", code: "NG", name: "尼日利亚", sortOrder: 120 },
  { id: "reg_eu", seedKey: "EU", code: "EU", name: "欧洲区", sortOrder: 130 },
  { id: "reg_global", seedKey: "GLOBAL", code: "GLOBAL", name: "全球 / 通用", sortOrder: 140 },
] as const;
