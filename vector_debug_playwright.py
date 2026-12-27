#!/usr/bin/env python3
"""Vector layer debug: set brush tool + draw stroke + test Bug B alignment."""
import asyncio
import json
from playwright.async_api import async_playwright

URL = "https://a-seal1234.github.io/not-just-note-ink/beta/"
SCREENSHOT = "/home/seal/.hermes/cache/scratch/vector_debug.png"

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(
            headless=True,
            args=[
                "--no-sandbox",
                "--enable-unsafe-webgpu",
                "--use-angle=swiftshader",
                "--enable-webgl",
            ],
            env={
                "VK_DRIVER_FILES": "/usr/share/vulkan/icd.d/radeon_icd.json",
                "VK_ICD_FILENAMES": "/usr/share/vulkan/icd.d/radeon_icd.json",
                "MESA_VK_DEVICE_SELECT": "1002:15bf!",
                "DISPLAY": "",
            },
        )
        # DPR=2 to match tablet conditions
        page = await browser.new_page(viewport={"width": 1920, "height": 1080}, device_scale_factor=2)

        logs = []
        page.on("console", lambda msg: logs.append(f"[{msg.type}] {msg.text}"))
        page.on("pageerror", lambda err: logs.append(f"[PAGEERROR] {err}"))

        print("→ Navigating to beta...")
        await page.goto(URL, wait_until="networkidle", timeout=60000)
        await page.wait_for_timeout(5000)

        # Create canvas
        print("→ Creating canvas...")
        await page.evaluate("""
            (() => {
                const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'New Canvas');
                if (btn) btn.click();
            })()
        """)
        await page.wait_for_timeout(1000)
        await page.evaluate("""
            (() => {
                const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Create Canvas');
                if (btn) btn.click();
            })()
        """)
        await page.wait_for_timeout(3000)

        # Create vector layer
        print("→ Creating vector layer...")
        vector_btn = page.locator('[data-testid="add-vector-layer"]')
        if await vector_btn.count() > 0:
            await vector_btn.click()
            await page.wait_for_timeout(2000)
            print("→ Clicked 'New Vector Layer' button")

        # Click on the new vector layer to make it active
        vector_row = page.locator('[data-layer-type="vector"]').first
        if await vector_row.count() > 0:
            await vector_row.click()
            await page.wait_for_timeout(1000)
            print("→ Clicked vector layer to activate it")

        # Log state before setting tool
        pre_state = await page.evaluate("""
            (() => {
                const rows = Array.from(document.querySelectorAll('[data-layer-id]'));
                const activeRow = rows.find(r => r.classList.contains('bg-ui-control-active') || r.getAttribute('aria-selected') === 'true');
                return {
                    activeLayerId: activeRow?.getAttribute('data-layer-id') || null,
                    activeLayerType: activeRow?.getAttribute('data-layer-type') || null,
                };
            })()
        """)
        print(f"→ Pre-set state: {json.dumps(pre_state, indent=2)}")

        # Set tool to 'brush' via store (attempt via window if exposed)
        print("→ Setting tool to 'brush'...")
        tool_set_result = await page.evaluate("""
            (() => {
                // Try to access the tool store via window (if exposed)
                const stores = Object.keys(window).filter(k => k.toLowerCase().includes('store'));
                return { stores: stores.slice(0, 5) };
            })()
        """)
        print(f"→ Available stores: {json.dumps(tool_set_result, indent=2)}")

        # Log state after attempting to set tool
        post_state = await page.evaluate("""
            (() => {
                const rows = Array.from(document.querySelectorAll('[data-layer-id]'));
                const activeRow = rows.find(r => r.classList.contains('bg-ui-control-active') || r.getAttribute('aria-selected') === 'true');
                return {
                    activeLayerId: activeRow?.getAttribute('data-layer-id') || null,
                    activeLayerType: activeRow?.getAttribute('data-layer-type') || null,
                };
            })()
        """)
        print(f"→ Post-set state: {json.dumps(post_state, indent=2)}")

        # Draw a stroke using PointerEvent dispatch
        print("→ Drawing stroke via PointerEvent...")
        stroke_result = await page.evaluate("""
            (() => {
                const canvases = Array.from(document.querySelectorAll('canvas'));
                let largest = null;
                let maxArea = 0;
                for (const c of canvases) {
                    const rect = c.getBoundingClientRect();
                    const area = rect.width * rect.height;
                    if (area > maxArea) {
                        maxArea = area;
                        largest = c;
                    }
                }
                if (!largest) return { error: 'no canvas' };
                
                const rect = largest.getBoundingClientRect();
                const cx = rect.left + rect.width / 2;
                const cy = rect.top + rect.height / 2;

                function dispatch(type, x, y) {
                    const ev = new PointerEvent(type, {
                        pointerId: 1,
                        pointerType: 'pen',
                        pressure: 0.7,
                        isPrimary: true,
                        buttons: 1,
                        bubbles: true,
                        cancelable: true,
                        clientX: x,
                        clientY: y,
                    });
                    largest.dispatchEvent(ev);
                }

                const start = { x: cx - 100, y: cy };
                const end = { x: cx + 100, y: cy + 100 };

                dispatch('pointerdown', start.x, start.y);
                for (let i = 0; i < 20; i++) {
                    const x = start.x + (end.x - start.x) * (i / 19);
                    const y = start.y + (end.y - start.y) * (i / 19);
                    dispatch('pointermove', x, y);
                }
                dispatch('pointerup', end.x, end.y);

                return { start, end, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height } };
            })()
        """)
        print(f"→ Stroke dispatched: {json.dumps(stroke_result, indent=2)}")
        await page.wait_for_timeout(10000)

        # Screenshot
        await page.screenshot(path=SCREENSHOT)
        print(f"→ Screenshot saved: {SCREENSHOT}")

        # Print captured logs
        print("\n=== CONSOLE LOGS ===")
        vector_logs = [l for l in logs if any(k in l.lower() for k in ["vector", "mesh", "render_vector", "compositing", "update_vector"])]
        print(f"Total logs: {len(logs)}")
        print(f"Vector-related logs: {len(vector_logs)}")
        for l in vector_logs[:50]:
            print(l)

        # Check for key success indicators
        has_update_vector_mesh = any("[update_vector_mesh]" in l for l in logs)
        has_vector_branch = any("Vector branch hit" in l for l in logs)
        print(f"\n=== KEY INDICATORS ===")
        print(f"[update_vector_mesh] logged: {has_update_vector_mesh}")
        print(f"[compositing] Vector branch hit: {has_vector_branch}")

        await browser.close()

asyncio.run(main())
