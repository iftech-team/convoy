import assert from "node:assert/strict";

/// The project switcher's own window, the project a new session starts in,
/// menus with a long list, and the slim tab column beside the window's
/// buttons. Starts in a project and ends in one, with the tab column on the
/// left and wide, as it found them.
export async function frameFlow(page, { primary, shots, paint, pickRow, openSwitcher, goHome }) {
  const shot = async (name) => shots && (await page.waitForTimeout(250), await page.screenshot({ path: `${shots}/${name}.png` }));
  const both = async (name) => {
    if (!shots) return;
    await shot(name);
    await paint("dark");
    await shot(`${name}-dark`);
    await paint("light");
  };
  const box = (selector) => page.locator(selector).first().boundingBox();
  const chosen = (name) => page.locator('.start [data-compose="project~new"]', { hasText: name }).waitFor();
  const projects = page.locator(".modal--palette .palette__row--project");

  // Many projects and tasks, as a workspace gets after a year.
  await page.evaluate(() => {
    const looks = [["sf:cart", "#0c8c5e"], ["sf:globe", "#c0392b"], ["🚚", ""], ["", "#8e44ad"], ["sf:cpu", "#2f6fde"], ["", ""]];
    window.manyProjects = Array.from({ length: 24 }, (_, n) => ({ id: `many${n}`, title: `Sample ${n + 1}`, path: `/fixture/many/sample-${n + 1}`, icon: looks[n % 6][0], color: looks[n % 6][1], sessions: 0, running: n === 2 ? 1 : 0 }));
    window.manyTasks = Array.from({ length: 40 }, (_, n) => ({ id: `long${n}`, project_id: "project", title: `Sample task number ${n + 1}`, details: "", findings: "", agent: "claude", status: "queued", mode: "none", session_id: null, round: 0, max_rounds: 2, depends_on: [], related: [], skills: [], docs: [] }));
    window.mockProjects.push(...window.manyProjects);
    window.mockTasks.push(...window.manyTasks);
    window.emitTauri("session:changed", "");
    window.emitTauri("tasks:changed", "");
  });

  // ⌘P: the projects alone, each with its icon in its colour, in large rows.
  await pickRow("project");
  await page.waitForFunction(() => window.mockProjects.length > 24);
  await page.keyboard.press(`${primary}+p`);
  await page.locator("#palette-input").waitFor();
  assert.equal(await projects.count(), await page.evaluate(() => window.mockProjects.length), "every project, and nothing else");
  assert.equal(await page.locator(".modal--palette .palette__row").count(), await projects.count());
  assert.equal(await projects.locator(".palette__tile .project-icon").count(), await projects.count());
  assert.ok((await projects.first().boundingBox()).height >= 48, "the rows are large");
  const tints = await projects.locator(".palette__tile").evaluateAll((all) => new Set(all.map((one) => getComputedStyle(one).backgroundColor)).size);
  assert.ok(tints > 4, `each has its colour (${tints})`);
  await page.locator('.palette__row--project[aria-current="true"]', { hasText: "Example" }).waitFor();
  await both("projects-palette");
  await page.keyboard.press("Escape");
  await page.locator("#palette-input").waitFor({ state: "detached" });
  // Arrows move, typing filters by name or folder, Enter opens.
  await page.keyboard.press(`${primary}+p`);
  await page.locator("#palette-input").waitFor();
  // The same key goes down the list, and nothing prints.
  await page.evaluate(() => addEventListener("keydown", (event) => event.code === "KeyP" && (window.printed = !event.defaultPrevented), true));
  await page.keyboard.press(`${primary}+p`);
  assert.equal(await page.evaluate(() => window.printed), false, "the window's own Print is kept away");
  assert.equal(await page.locator(".palette__row--project").nth(1).evaluate((row) => row.classList.contains("palette__row--on")), true);
  await page.keyboard.press("ArrowDown");
  for (let up = 0; up < 3; up += 1) await page.keyboard.press("ArrowUp");
  const last = await page.locator(".palette__row--on").boundingBox();
  const list = await box(".palette__list");
  assert.ok(last.y >= list.y - 1 && last.y + last.height <= list.y + list.height + 1, "the row picked by keys stays in sight");
  await page.locator("#palette-input").fill("no such project");
  await page.locator(".modal--palette .menu__empty").waitFor();
  await page.locator("#palette-input").fill("sample-17");
  assert.equal(await projects.count(), 1, "found by its folder");
  await page.keyboard.press("Enter");
  await page.locator(".header__name", { hasText: "Sample 17" }).waitFor();
  await page.locator(".switcher", { hasText: "Sample 17" }).waitFor();

  // In a terminal the key is the window's too, and the shell never gets it.
  await pickRow("project");
  await page.locator('.sidebar__list [data-open="builder"]').first().click();
  await page.locator(".xterm-helper-textarea").first().focus();
  const typed = () => page.evaluate(() => window.checkCalls.filter((entry) => entry.cmd === "terminal_write").length);
  const before = await typed();
  await page.keyboard.press(`${primary}+p`);
  await projects.first().waitFor();
  assert.equal(await typed(), before);
  await page.keyboard.press("Escape");
  await page.locator("#palette-input").waitFor({ state: "detached" });
  // Whoever gave the key to something else keeps it there.
  assert.deepEqual(
    await page.evaluate(async () => {
      const { state } = await import("/src/state.js");
      const { binding } = await import("/src/shortcuts.js");
      const was = state.settings.shortcuts;
      const free = binding("projects");
      state.settings.shortcuts = { shell: "mod+p" };
      const kept = [free, binding("shell"), binding("projects")];
      state.settings.shortcuts = was;
      return kept;
    }),
    ["mod+p", "mod+p", ""],
  );

  // A new session is in the project it was asked for, or the one on screen.
  const all = async () => {
    await openSwitcher();
    await page.locator('.projects-menu [data-action="all-projects"]').click();
    await page.locator(".switcher", { hasText: "All projects" }).waitFor();
  };
  await all();
  await page.locator('.sidebar [data-action="new-session"]').click();
  await chosen("Choose a project");
  await page.locator('.side-caption--project[data-project="other"]').click({ button: "right" });
  await page.locator('.menu [data-menu-act="new-session"]').click();
  await chosen("Other");
  // Asked again there, the choice stays.
  await page.keyboard.press(`${primary}+n`);
  await chosen("Other");
  // A project's page, and a session, name their project; Home of all does not.
  for (const ask of [() => page.keyboard.press(`${primary}+n`), () => page.locator('.sidebar [data-action="new-session"]').click()]) {
    await page.locator('.side-caption--project[data-project="project"]').click();
    await page.locator(".header__name", { hasText: "Example" }).waitFor();
    await ask();
    await chosen("Example");
    await page.locator('.sidebar__list [data-open="notes"]').first().click();
    await page.locator(".workbench__bar .crumb--session").waitFor();
    await ask();
    await chosen("Other");
    await goHome();
    await ask();
    await chosen("Choose a project");
  }
  await pickRow("project");
  await page.locator('.sidebar [data-action="new-session"]').click();
  await chosen("Example");

  // Two projects picked one after the other: the slower answer, of the first,
  // does not put its sessions under the second.
  await page.evaluate(() => {
    const { invoke } = window.__TAURI_INTERNALS__;
    window.plainInvoke = invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "sessions_for" && args.projectId === "other") await new Promise((resolve) => setTimeout(resolve, 400));
      return invoke(cmd, args);
    };
  });
  await page.evaluate(() => {
    for (const id of ["other", "project"]) {
      const row = Object.assign(document.createElement("button"), { hidden: true });
      row.dataset.project = id;
      document.querySelector("#app").append(row);
      row.click();
    }
  });
  await page.waitForTimeout(700);
  await page.locator(".header__name", { hasText: "Example" }).waitFor();
  await page.locator('.header [data-tab="sessions"]').click();
  await page.locator('.main [data-open="builder"]').first().waitFor();
  assert.equal(await page.locator('.main [data-open="notes"]').count(), 0, "no session of another project");
  await page.evaluate(() => (window.__TAURI_INTERNALS__.invoke = window.plainInvoke));

  // A long menu over the composer stays in the window and scrolls inside.
  await page.locator('.sidebar [data-action="new-session"]').click();
  await chosen("Example");
  const inside = async (what) => {
    await page.locator(`.start [data-compose="${what}~new"]`).click();
    const menu = page.locator(".menu--compose");
    await menu.waitFor();
    await page.waitForTimeout(200);
    const at = await menu.boundingBox();
    const { height } = page.viewportSize();
    assert.ok(at.y >= 0 && at.y + at.height <= height, `the ${what} menu is inside a window ${height} high (${at.y}, ${at.height})`);
    const lastRow = menu.locator(".menu__item").last();
    await menu.hover();
    await page.mouse.wheel(0, 4000);
    await page.waitForTimeout(100);
    const row = await lastRow.boundingBox();
    assert.ok(row.y + row.height <= at.y + at.height + 1, `the ${what} menu scrolls to its end`);
    return menu;
  };
  for (const size of [{ width: 1280, height: 840 }, { width: 860, height: 560 }]) {
    await page.setViewportSize(size);
    for (const what of ["project", "task", "agent", "model", "branch", "more"]) {
      if (!(await page.locator(`.start [data-compose="${what}~new"]`).count())) continue;
      await inside(what);
      if (["project", "task"].includes(what)) await both(`compose-${what}-${size.height}`);
      await page.keyboard.press("Escape");
      await page.locator("#app .menu--compose").waitFor({ state: "detached" });
    }
  }
  await page.setViewportSize({ width: 1280, height: 840 });

  // Nothing shows a scrollbar, and the empty message has nothing to scroll.
  const bars = await page.evaluate(() =>
    [...document.querySelectorAll("*")].filter((node) => getComputedStyle(node).scrollbarWidth !== "none" || node.offsetWidth - node.clientWidth > 14 && /auto|scroll/.test(getComputedStyle(node).overflowY) && !["SELECT", "INPUT"].includes(node.tagName)).map((node) => `${node.tagName}.${node.className}`),
  );
  assert.deepEqual(bars, [], "no scrollbar anywhere");
  const field = await page.evaluate(() => {
    const node = document.querySelector("#start-prompt");
    return { over: node.scrollWidth - node.clientWidth, x: getComputedStyle(node).overflowX };
  });
  assert.deepEqual(field, { over: 0, x: "hidden" });

  // The slim column and the window's buttons each have their room, at rest
  // and widened, on both sides, with the sidebar there and away.
  const setting = async (side) => {
    await page.keyboard.press(`${primary}+Period`);
    await page.locator('[data-settings-section="General"]').click();
    await page.locator(`[data-pref-set="tab_side"][data-value="${side}"]`).click();
    await page.waitForFunction((value) => window.savedSettings.tab_side === value, side);
    await page.locator('[data-action="close-settings"]').click();
    await page.locator(`.shell--vtabs-${side} .vtabs`).waitFor();
  };
  const apart = async (where) => {
    const clash = await page.evaluate(() => {
      const box = (node) => node.getBoundingClientRect();
      const column = box(document.querySelector(".vtabs"));
      const seen = [...document.querySelectorAll(".nav__button, .header *, .workbench__bar *, .task-bar *")].filter((node) => box(node).width && !node.closest(".sidebar"));
      const hits = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
      const nav = [...document.querySelectorAll(".nav__button")].filter((node) => !node.closest(".sidebar"));
      const bar = seen.filter((node) => !node.closest(".nav") && !node.children.length);
      return [
        ...seen.filter((node) => hits(box(node), column)).map((node) => `column over ${node.className || node.tagName}`),
        ...nav.flatMap((one) => bar.filter((node) => hits(box(one), box(node))).map((node) => `button over ${node.className || node.tagName}`)),
      ];
    });
    assert.deepEqual(clash, [], where);
  };
  // The column starts where the page's bar ends, and at rest every icon is in
  // the middle of it.
  const flush = async (where) => {
    const at = await page.evaluate(() => {
      const bar = document.querySelector(".main .workbench__bar, .main .header");
      return { bar: bar?.getBoundingClientRect().bottom, column: document.querySelector(".vtabs").getBoundingClientRect().top };
    });
    if (at.bar !== undefined) assert.ok(Math.abs(at.bar - at.column) <= 1, `no gap under the bar: ${where} (${at.bar}, ${at.column})`);
  };
  const centred = async (where) => {
    const off = await page.evaluate(() => {
      const column = document.querySelector(".vtabs").getBoundingClientRect();
      return [...document.querySelectorAll(".vtabs .tab-group__open > :first-child, .vtabs .tab-item__view")]
        .map((node) => node.getBoundingClientRect())
        .filter((box) => box.width)
        .map((box) => box.left + box.width / 2 - column.left - column.width / 2)
        .filter((away) => Math.abs(away) > 1.5);
    });
    assert.deepEqual(off, [], `icons in the middle: ${where}`);
  };
  const places = {
    page: async () => (await page.keyboard.press(`${primary}+p`), await page.locator("#palette-input").fill("Example"), await page.keyboard.press("Enter"), await page.locator(".header__name", { hasText: "Example" }).waitFor()),
    session: async () => (await page.keyboard.press(`${primary}+k`), await page.locator("#palette-input").fill("Release notes"), await page.keyboard.press("Enter"), await page.locator(".workbench__bar").first().waitFor()),
    start: async () => (await page.keyboard.press(`${primary}+n`), await page.locator(".start").waitFor()),
  };
  await places.session();
  await page.locator('.vtabs [data-action="tabs-slim"]').click();
  for (const side of ["left", "right"]) {
    if (side === "right") await setting("right");
    for (const [name, go] of Object.entries(places)) {
      await go();
      for (const width of [1280, 860]) {
        await page.setViewportSize({ width, height: 840 });
        for (const away of width === 860 ? [true] : [false, true]) {
          if (width > 900 && away) {
            await page.keyboard.press(`${primary}+b`);
            await page.locator(".sidebar").waitFor({ state: "detached" });
          }
          await page.mouse.move(640, 500);
          await page.waitForFunction(() => document.querySelector(".vtabs").getBoundingClientRect().width < 60);
          const where = `${name}, column on the ${side}, ${width} wide${away ? ", no sidebar" : ""}`;
          await apart(where);
          await flush(where);
          await centred(where);
          const room = await page.evaluate(() => document.querySelector(".main").getBoundingClientRect().width);
          assert.equal((await box(".vtabs")).width, 52, `as wide as its place: ${where}`);
          assert.ok(room >= width - 52 - (away ? 0 : 320), `the page keeps its width: ${where} (${room})`);
          if (away) await both(`slim-${side}-${name}-${width}`);
          await page.locator(".vtabs__list").hover();
          await page.waitForFunction(() => document.querySelector(".vtabs").getBoundingClientRect().width > 200);
          await apart(`widened: ${where}`);
          await flush(`widened: ${where}`);
          if (away) await both(`slim-${side}-${name}-${width}-open`);
          if (width > 900 && away) {
            await page.keyboard.press(`${primary}+b`);
            await page.locator(".sidebar").waitFor();
            await page.waitForFunction(() => !document.querySelector(".shell--sliding"));
          }
        }
      }
      await page.setViewportSize({ width: 1280, height: 840 });
    }
  }
  await setting("left");
  await page.locator('.vtabs [data-action="tabs-slim"]').click();
  await page.locator(".vtabs--slim").waitFor({ state: "detached" });

  // As it was found.
  await page.evaluate(() => {
    for (const [list, added] of [[window.mockProjects, window.manyProjects], [window.mockTasks, window.manyTasks]]) for (const item of added) list.splice(list.indexOf(item), 1);
    window.emitTauri("session:changed", "");
    window.emitTauri("tasks:changed", "");
  });
  await pickRow("project");
}
