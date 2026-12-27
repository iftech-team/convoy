import assert from "node:assert/strict";

/// The second way of working: every project in the sidebar, their open
/// sessions in the column on the other side, and the line at the bottom.
/// Starts in Focus on the project "project" and ends there.
export async function operatorFlow(page, { primary, shots, paint, pickRow, goHome }) {
  const both = async (name) => {
    if (!shots) return;
    for (const theme of ["light", "dark"]) {
      await paint(theme);
      await page.waitForTimeout(250);
      await page.screenshot({ path: `${shots}/${name}-${theme}.png` });
    }
    await paint("light");
  };
  const general = async () => {
    await page.keyboard.press(`${primary}+Period`);
    await page.locator('[data-settings-section="General"]').click();
  };
  const close = () => page.locator('[data-action="close-settings"]').click();
  const mode = async (name) => {
    await general();
    await page.locator(`[data-pref-set="mode"][data-value="${name}"]`).click();
    await page.locator(`[data-pref-set="mode"][data-value="${name}"][aria-pressed="true"]`).waitFor();
  };
  const side = async (name) => {
    await general();
    await page.locator(`[data-pref-set="sidebar_side"][data-value="${name}"]`).click();
    await page.waitForFunction((value) => window.savedSettings.sidebar_side === value, name);
    await close();
  };
  const read = (what) => page.evaluate(async (what) => { const { state } = await import("/src/state.js"); return structuredClone(state[what]); }, what);
  const column = () => page.locator(".vtabs__list [data-tab-open]").evaluateAll((all) => all.map((one) => one.dataset.tabOpen));

  // A workspace with many projects and dozens of open sessions.
  await page.evaluate(async () => {
    const looks = [["sf:cart", "#0c8c5e"], ["sf:globe", "#c0392b"], ["🚚", ""], ["", "#8e44ad"], ["sf:cpu", "#2f6fde"], ["", ""]];
    const names = ["Shop", "Payments", "Mobile app", "Support bot", "Website", "Analytics", "Delivery", "Help centre", "Infrastructure", "Search", "Loyalty", "Warehouse"];
    const jobs = ["Filter by size", "Discount by code", "Empty cart on a phone", "Retry a payment", "Partial refund"];
    window.manyIds = [];
    names.forEach((title, n) => {
      window.mockProjects.push({ id: `op${n}`, title, path: `/fixture/op/${n}`, group: n > 9 ? "Later" : "", icon: looks[n % 6][0], color: looks[n % 6][1], sessions: 5, running: n % 3 ? 3 : 1 });
      jobs.forEach((job, at) => {
        const id = `op${n}-${at}`;
        window.manyIds.push(id);
        window.mockSessions.push({ id, project_id: `op${n}`, title: job, agent: at % 2 ? "codex" : "claude", provider_id: "", started: true, running: at < 3, view: "terminal", pinned: false, review_of: null });
      });
    });
    const { state } = await import("/src/state.js");
    window.tabsBefore = [...state.tabs];
    window.emitTauri("session:changed", "");
  });
  await page.waitForFunction(async () => (await import("/src/state.js")).state.allSessions.length > 60);
  // An agent's word, as the monitor would bring it.
  await page.evaluate(async () => {
    const { state } = await import("/src/state.js");
    for (const id of ["op1-0", "op3-1", "op10-0"]) (state.agentState.set(id, "waiting"), state.waitingSince.set(id, Date.now()));
    state.agentState.set("op2-0", "done");
  });

  // On: from the settings alone, over what was open. Focus keeps its look.
  await pickRow("project");
  await page.locator('.sidebar__list [data-open="builder"]').first().click();
  await page.locator(".workbench__bar .crumb--session").waitFor();
  assert.equal(await page.locator(".status").count(), 0, "Focus has no line at the bottom");
  await general();
  assert.equal(await page.locator('[data-pref-set="sidebar_side"]').count(), 0, "the side is an operator's");
  await close();
  const tabs = await read("tabs");
  await mode("operator");
  assert.equal(await page.locator('[data-pref-set="tab_layout"], [data-pref-set="tab_side"]').count(), 0, "the column has its place");
  await page.locator('[data-pref-set="sidebar_side"][data-value="left"][aria-pressed="true"]').waitFor();
  if (shots) await page.screenshot({ path: `${shots}/operator-settings.png` });
  // Folding by itself is the column's own setting, here too.
  const folds = await page.evaluate(() => !!window.savedSettings.tab_auto_fold);
  if (folds) await page.locator('[data-pref-toggle="tab_auto_fold"]').click();
  await page.waitForFunction(() => !window.savedSettings.tab_auto_fold);
  await close();
  assert.equal(await read("sessionId"), "builder", "the open session stays open");
  assert.deepEqual(await read("tabs"), tabs, "and every tab");
  await page.evaluate(async () => {
    const { state } = await import("/src/state.js");
    state.collapsedTabs.clear();
    state.tabs.push(...window.manyIds.filter((id) => !state.tabs.includes(id)));
    window.emitTauri("session:changed", "");
  });
  await page.locator('.vtabs [data-tab-group="op11"]').waitFor({ state: "attached" });

  // The sidebar: each project once, with how many sessions, and no session.
  const rows = page.locator(".sidebar .project-row");
  assert.equal(await rows.count(), await page.evaluate(() => window.mockProjects.length));
  assert.equal(await page.locator(".sidebar .side-session").count(), 0);
  const row = (id) => page.locator(`.sidebar .project-row[data-menu-project="${id}"]`);
  await row("op1").getByText("1 waiting").waitFor();
  assert.equal(await row("op0").locator(".project-row__total").textContent(), "5");
  // Folded, a group says that one of its projects waits.
  const later = page.locator('.sidebar [data-group-toggle="Later"]');
  await later.click();
  await later.getByText("1 waiting").waitFor();
  await later.click();
  await row("op10").waitFor();

  // The column has every project's tabs, whichever project is on screen.
  const all = await column();
  assert.ok(all.length > 60, `every open session (${all.length})`);
  await page.locator('.vtabs [data-tab-open="op1-0"]').getByText("waits").waitFor({ state: "attached" });
  await both("operator-many");
  await row("op3").locator(".project-row__main").click();
  await page.locator(".header__name", { hasText: "Support bot" }).waitFor();
  await row("op3").locator('[aria-current="page"]').waitFor();
  await both("operator-project");
  assert.ok((await column()).length >= all.length, "a project's page narrows nothing");
  await page.keyboard.press(`${primary}+p`);
  await page.locator("#palette-input").fill("Payments");
  await page.keyboard.press("Enter");
  await page.locator(".header__name", { hasText: "Payments" }).waitFor();
  assert.ok((await column()).length >= all.length, "nor does ⌘P");
  await goHome();
  await page.locator('.nav [data-action="home"]').waitFor();
  assert.equal(await page.locator('.project-row [aria-current="page"]').count(), 0, "Home is of every project");
  await both("operator-home");

  // The line at the bottom: how many wait, and the way to them.
  const waits = page.locator(".status__item--waits");
  await waits.getByText("4 need you").waitFor();
  await waits.click();
  await page.locator(".menu.inbox").waitFor();
  await both("operator-waiting");
  await page.keyboard.press("Escape");
  await page.locator("#app .menu.inbox").waitFor({ state: "detached" });
  const inside = async (action, menu) => {
    await page.locator(`.status [data-action="${action}"]`).first().click();
    const shown = page.locator(`#app ${menu}`);
    await shown.waitFor();
    await page.waitForTimeout(220);
    const at = await shown.boundingBox();
    const bar = await page.locator(".status").boundingBox();
    const { width } = page.viewportSize();
    assert.ok(at.x >= 0 && at.x + at.width <= width && at.y >= 0 && at.y + at.height <= bar.y + 1, `${action}'s menu is over the line (${JSON.stringify(at)})`);
    await page.keyboard.press("Escape");
    await shown.waitFor({ state: "detached" });
  };
  await inside("limits", ".menu.limits");
  await inside("account-menu", ".menu--status");
  await inside("running-menu", ".menu--running");
  await inside("awake-menu", ".menu--awake");
  // One alone is opened right away.
  await page.evaluate(async () => {
    const { state } = await import("/src/state.js");
    for (const id of ["op1-0", "op3-1", "op10-0"]) state.agentState.delete(id);
    window.emitTauri("session:changed", "");
  });
  await waits.getByText("1 needs you").click();
  await page.waitForFunction(async () => (await import("/src/state.js")).state.sessionId === "builder");

  // ⌘1–9 and the arrows go by the column, across projects.
  const third = (await column())[2];
  await page.keyboard.press(`${primary}+3`);
  await page.waitForFunction(async (id) => (await import("/src/state.js")).currentTab() === id, third);
  await page.locator('.vtabs [data-tab-open="op2-1"]').click();
  await page.waitForFunction(async () => (await import("/src/state.js")).state.sessionId === "op2-1");

  // Many sessions stay quick to draw.
  const took = await page.evaluate(async () => {
    const { changed } = await import("/src/state.js");
    const all = [];
    for (let n = 0; n < 15; n += 1) {
      const from = performance.now();
      changed();
      all.push(performance.now() - from);
    }
    return all.sort((a, b) => a - b)[7];
  });
  if (shots) console.log(`operator: a redraw with ${all.length} tabs takes ${took.toFixed(1)} ms`);
  assert.ok(took < 100, `a redraw takes ${took} ms`);

  // Either side, at every width, shown and hidden, wide and slim: nothing
  // covers anything and nothing runs off.
  const fits = async (where) => {
    const wrong = await page.evaluate(() => {
      const box = (node) => node.getBoundingClientRect();
      const hits = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
      const leaves = [...document.querySelectorAll(".header *, .workbench__bar *, .vtabs__filter, .sidebar:not(.sidebar--over) *")].filter((node) => !node.children.length && box(node).width && box(node).height);
      const bar = document.querySelector(".status");
      return [
        ...[...document.querySelectorAll(".nav__button")].filter((one) => one.closest(".nav")).flatMap((one) => leaves.filter((node) => hits(box(one), box(node))).map((node) => `button over ${node.className || node.tagName}`)),
        ...(bar.scrollWidth > bar.clientWidth ? [`the line is cut: ${bar.scrollWidth} in ${bar.clientWidth}`] : []),
        ...(hits(box(bar), box(document.querySelector(".main"))) || hits(box(bar), box(document.querySelector(".vtabs"))) ? ["the line covers the page"] : []),
        ...(document.documentElement.scrollWidth > innerWidth ? ["wider than the window"] : []),
      ];
    });
    assert.deepEqual(wrong, [], where);
  };
  for (const at of ["left", "right"]) {
    await side(at);
    const sidebar = await page.locator(".sidebar").boundingBox();
    const tabsAt = await page.locator(".vtabs").boundingBox();
    assert.equal(sidebar.x < tabsAt.x, at === "left", "the column takes the other side");
    for (const slim of [false, true]) {
      if (slim) await page.locator('.vtabs [data-action="tabs-slim"]').click();
      await page.mouse.move(640, 400);
      for (const go of ["session", "page"]) {
        if (go === "page") await page.locator(".workbench__bar .crumb__muted").click();
        for (const width of [1280, 901, 720]) {
          await page.setViewportSize({ width, height: 760 });
          await page.waitForFunction((over) => !document.querySelector(".sidebar") === over, width <= 900);
          await fits(`${go}, sidebar ${at}, ${slim ? "slim" : "wide"}, ${width}`);
          if (!slim || width === 1280) await both(`operator-${at}-${go}-${width}${slim ? "-slim" : ""}`);
          await page.keyboard.press(`${primary}+b`);
          await page.waitForFunction((over) => !!document.querySelector(".sidebar") === over, width <= 900);
          await page.waitForFunction(() => !document.querySelector(".shell--sliding"));
          if (width > 900) await fits(`${go}, no sidebar (${at}), ${slim ? "slim" : "wide"}, ${width}`);
          else {
            // Once it has slid in, it is at its own edge.
            await page.waitForFunction(([at, width]) => {
              const over = document.querySelector(".sidebar--over").getBoundingClientRect();
              return Math.abs(at === "left" ? over.left : over.right - width) < 1;
            }, [at, width]);
            if (go === "page" && !slim) await both(`operator-${at}-over`);
          }
          await page.keyboard.press(`${primary}+b`);
          await page.waitForFunction((over) => !document.querySelector(".sidebar") === over, width <= 900);
          await page.waitForFunction(() => !document.querySelector(".shell--sliding"));
        }
        await page.setViewportSize({ width: 1280, height: 840 });
      }
      if (slim) await page.locator('.vtabs [data-action="tabs-slim"]').click();
      await page.locator('.vtabs [data-tab-open="op2-1"]').click();
      await page.locator(".workbench__bar .crumb--session").waitFor();
    }
    // The edge between the page and the column drags on either side.
    const before = (await page.locator(".vtabs").boundingBox()).width;
    const edge = await page.locator(".vtabs__resize").boundingBox();
    await page.mouse.move(edge.x + 3, 400);
    await page.mouse.down();
    await page.mouse.move(edge.x + 3 + (at === "left" ? -20 : 20), 400, { steps: 3 });
    await page.mouse.up();
    const after = (await page.locator(".vtabs").boundingBox()).width;
    assert.ok(Math.abs(after - before - 20) <= 2, `wider as dragged (${before} → ${after})`);
  }
  await side("left");

  // The mode outlives the window. Back in Focus: the project it was on, its
  // tabs alone in the column, and nothing closed.
  assert.equal(await page.evaluate(() => localStorage.getItem("convoy.mode")), "operator");
  const open = await read("tabs");
  await mode("focus");
  await page.locator('[data-pref-set="tab_layout"]').first().waitFor();
  await close();
  await page.locator(".switcher", { hasText: "Example" }).waitFor();
  await page.locator(".side-caption").first().waitFor();
  assert.equal(await page.locator(".status, .sidebar .project-row").count(), 0);
  assert.deepEqual((await read("tabs")).filter((id) => !id.startsWith("project:")), open.filter((id) => !id.startsWith("project:")), "no tab was closed");
  assert.ok((await column()).every((id) => !id.startsWith("op")), "the column has the project's own again");
  // From the Home of every project, Focus shows the project's own page.
  await mode("operator");
  await close();
  await goHome();
  await mode("focus");
  await close();
  // Its name gives way to the wide column, so the page is known by its row.
  await page.locator('.header [data-menu-project="project"]').waitFor({ state: "attached" });
  // On all projects, the open session stays where it is.
  await page.locator('.sidebar [data-action="projects-menu"]').click();
  await page.locator('.projects-menu [data-action="all-projects"]').click();
  await page.locator(".switcher", { hasText: "All projects" }).waitFor();
  await mode("operator");
  await close();
  await page.locator('.vtabs [data-tab-open="op2-1"]').click();
  await page.locator(".workbench__bar .crumb--session").waitFor();
  await mode("focus");
  if (folds) await page.locator('[data-pref-toggle="tab_auto_fold"]').click();
  await close();
  assert.equal(await read("sessionId"), "op2-1");
  await page.locator(".switcher", { hasText: "All projects" }).waitFor();

  await page.evaluate(async () => {
    for (const list of [window.mockSessions, window.mockProjects]) list.splice(0, list.length, ...list.filter((item) => !/^op\d/.test(item.id)));
    const { state } = await import("/src/state.js");
    state.sessionId = null;
    state.tabs = window.tabsBefore;
    window.emitTauri("session:changed", "");
  });
  await page.waitForFunction(async () => !(await import("/src/state.js")).state.projects.some((item) => item.id === "op1"));
  await pickRow("project");
  await page.evaluate(async () => {
    const { state, saveTabColumn } = await import("/src/state.js");
    state.tabColumnWidth = 300;
    saveTabColumn();
  });
}
