import type { LocaleCode } from "./locales.ts";

/** "Install as an app" button and its how-to (public footer and admin menu). */
export interface InstallMessages {
  install: string;
  installAdmin: string;
  title: string;
  iosSteps: [string, string, string];
  androidSteps: [string, string];
  close: string;
}

export const INSTALL_MESSAGES: Record<LocaleCode, InstallMessages> = {
  th: {
    install: "ติดตั้งแอป",
    installAdmin: "ติดตั้งแอปหลังบ้าน",
    title: "ติดตั้งเป็นแอปบนหน้าจอโฮม",
    iosSteps: [
      "แตะปุ่ม แชร์ (สี่เหลี่ยมมีลูกศรชี้ขึ้น) ในแถบของ Safari",
      "เลื่อนลงแล้วแตะ “เพิ่มไปยังหน้าจอโฮม”",
      "แตะ “เพิ่ม” — ไอคอนแอปจะอยู่บนหน้าจอโฮม",
    ],
    androidSteps: [
      "แตะเมนู ⋮ มุมขวาบนของ Chrome",
      "แตะ “ติดตั้งแอป” หรือ “เพิ่มไปยังหน้าจอหลัก” แล้วกดยืนยัน",
    ],
    close: "ปิด",
  },
  en: {
    install: "Install app",
    installAdmin: "Install admin app",
    title: "Install on your home screen",
    iosSteps: [
      "Tap Share (the square with an arrow) in Safari's bar",
      "Scroll down and tap “Add to Home Screen”",
      "Tap “Add” — the app icon is on your home screen",
    ],
    androidSteps: [
      "Tap the ⋮ menu at the top right of Chrome",
      "Tap “Install app” or “Add to Home screen”, then confirm",
    ],
    close: "Close",
  },
  "zh-CN": {
    install: "安装应用",
    installAdmin: "安装管理后台应用",
    title: "添加到主屏幕",
    iosSteps: [
      "点击 Safari 栏中的“分享”按钮（带向上箭头的方框）",
      "向下滚动并点击“添加到主屏幕”",
      "点击“添加”——应用图标将出现在主屏幕上",
    ],
    androidSteps: [
      "点击 Chrome 右上角的 ⋮ 菜单",
      "点击“安装应用”或“添加到主屏幕”，然后确认",
    ],
    close: "关闭",
  },
};
