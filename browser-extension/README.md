# Trexpanda browser extension (Chrome and Edge)

Adds **Trexpanda: Create snippet** to the right-click menu when text is selected on a web page.
It opens the Trexpanda desktop app's New snippet window with the text filled in (through a
`trexpanda://new-snippet?text=...` link that the desktop app registers). Nothing is sent over the
network, and nothing is saved until the user adds a trigger and presses Save.

- Permissions: `contextMenus`, `activeTab` (only the tab you right-clicked, only when you click the
  menu item), `scripting` (to read the selection with its line breaks). No site access otherwise.
- Needs a desktop app version that registers `trexpanda://` links (the release after 0.3.27, or test build 54+).

## Try it without the store
1. Open `chrome://extensions` (or `edge://extensions`), switch on **Developer mode**.
2. **Load unpacked** and pick this `browser-extension` folder (or the unzipped `Trexpanda-browser-extension.zip`).
3. Select text on any page, right-click, choose **Trexpanda: Create snippet**. The first time, the
   browser asks "Open Trexpanda?": tick "Always allow" and press Open.

## Publish
Zip the contents of this folder and upload it to the Chrome Web Store developer dashboard and to
Microsoft Edge Add-ons (Partner Center). Bump `version` in `manifest.json` for each upload.
