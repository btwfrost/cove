import { BASE, STAMP, note, skip, api } from '../harness.mjs';
import { seedLongMessages, scrollSnapshot, SLOW_PICTURE, serveSlowPicture, addLatePicture } from '../scrollTools.mjs';

export async function checkScrollRefresh(ctx) {
  const { owner, member, channel, channelUrl, channelMarker } = ctx;
  await serveSlowPicture(owner.page);
  await seedLongMessages(member, `/api/channels/${channel.id}/messages`, channelMarker);
  await owner.page.setViewportSize({ width: 1440, height: 900 });
  await owner.page.goto(channelUrl, { waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(500);
  const channelScroll = await scrollSnapshot(owner.page, channelMarker);
  const channelStart = await channelScroll.state();
  note(
    channelStart.max > 100 && channelStart.bottom <= 4,
    'the channel opens at the newest message',
    JSON.stringify(channelStart),
  );
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(600);
  const channelReloaded = await channelScroll.state();
  note(
    channelReloaded.bottom <= 4 && channelReloaded.top > 0,
    'a channel refresh stays at the newest message',
    JSON.stringify(channelReloaded),
  );
  // A slow picture can arrive well after the first paint. The list must still
  // hold the newest message in view, and keep it after the next refresh.
  await owner.page.waitForTimeout(1900);
  const channelBeforeLate = await channelScroll.state();
  await addLatePicture(channelScroll.list, 'row');
  await owner.page.waitForTimeout(1100);
  const channelLate = await channelScroll.state();
  note(
    channelLate.bottom <= 4 && channelLate.max >= channelBeforeLate.max + 300,
    'a late picture above the newest message keeps the channel at the bottom',
    JSON.stringify({ before: channelBeforeLate.max, after: channelLate }),
  );
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(600);
  const channelAgain = await channelScroll.state();
  note(
    channelAgain.bottom <= 4 && channelAgain.top > 0,
    'the channel stays at the newest message after the next refresh',
    JSON.stringify(channelAgain),
  );

  // A wheel scroll belongs to the reader: release the hold and remember it.
  const channelBox = await channelScroll.list.boundingBox();
  if (channelBox) {
    await owner.page.mouse.move(channelBox.x + channelBox.width / 2, channelBox.y + channelBox.height / 2);
    await owner.page.mouse.wheel(0, -360);
  } else {
    skip('wheel scroll gesture', 'the message list had no box');
  }
  await owner.page.waitForTimeout(500);
  const wheeled = await channelScroll.state();
  const wheeledAnchor = await channelScroll.anchor();
  note(
    wheeled.bottom > 100 && wheeled.bottom < wheeled.max,
    'a wheel scroll is not pulled back to the bottom',
    JSON.stringify(wheeled),
  );
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(700);
  const wheeledAfter = await channelScroll.anchor();
  note(
    Boolean(wheeledAnchor.id) &&
      wheeledAfter.id === wheeledAnchor.id &&
      Math.abs((wheeledAfter.offset ?? 0) - (wheeledAnchor.offset ?? 0)) <= 2,
    'the wheel scroll place survives a refresh',
    `${JSON.stringify(wheeledAnchor)} -> ${JSON.stringify(wheeledAfter)}`,
  );

  await channelScroll.list.evaluate((node) => {
    node.scrollTop = Math.min(240, Math.max(0, node.scrollHeight - node.clientHeight - 40));
  });
  await owner.page.waitForTimeout(500);
  const channelAnchorBefore = await channelScroll.anchor();
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(700);
  const channelAnchorAfter = await channelScroll.anchor();
  note(
    Boolean(channelAnchorBefore.id) &&
      channelAnchorAfter.id === channelAnchorBefore.id &&
      Math.abs((channelAnchorAfter.offset ?? 0) - (channelAnchorBefore.offset ?? 0)) <= 2,
    'a channel refresh restores an older scroll place',
    `${JSON.stringify(channelAnchorBefore)} -> ${JSON.stringify(channelAnchorAfter)}`,
  );
  await owner.page.waitForTimeout(1900);
  const channelBeforeAnchorLate = await channelScroll.state();
  await addLatePicture(channelScroll.list, 'top');
  await owner.page.waitForTimeout(1100);
  const channelAnchorLate = await channelScroll.anchor();
  const channelAnchorLateState = await channelScroll.state();
  note(
    channelAnchorLate.id === channelAnchorBefore.id &&
      Math.abs((channelAnchorLate.offset ?? 0) - (channelAnchorBefore.offset ?? 0)) <= 2 &&
      channelAnchorLateState.max >= channelBeforeAnchorLate.max + 300,
    'a late picture keeps the restored channel place',
    `${JSON.stringify(channelAnchorBefore)} -> ${JSON.stringify(channelAnchorLate)}`,
  );

  // A restored position near the top must not fetch an older page while the
  // hold is active. A prepend and the hold correction would move the view twice.
  await channelScroll.list.evaluate((node) => {
    node.querySelector('[data-late-layout]')?.remove();
  });
  await owner.page.waitForTimeout(150);
  await channelScroll.list.evaluate((node) => {
    node.scrollTop = 20;
  });
  await owner.page.waitForTimeout(600);
  const nearTopExpected = await channelScroll.anchor();
  let initialMessages = null;
  let olderRequests = 0;
  const messagesPattern = `**/api/channels/${channel.id}/messages**`;
  await owner.page.route(messagesPattern, async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.searchParams.has('before')) {
      olderRequests += 1;
      const first = initialMessages?.[0];
      const older = first
        ? [0, 1, 2].map((index) => ({
            ...first,
            id: `older-${STAMP}-${index}`,
            content: `Older ${index} ${STAMP}\n${'older line\n'.repeat(35)}`,
            createdAt: Number(first.createdAt) - (index + 1) * 60_000,
          }))
        : [];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ messages: older, hasMore: false }),
      });
    } else {
      const response = await route.fetch();
      const data = await response.json();
      initialMessages = data.messages;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...data, hasMore: true }),
      });
    }
  });
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(900);
  const nearTop = await channelScroll.state();
  const nearTopAnchor = await channelScroll.anchor();
  note(
    olderRequests === 0 &&
      nearTop.top >= 10 &&
      nearTop.top <= 40 &&
      nearTopAnchor.id === nearTopExpected.id &&
      nearTopAnchor.offset === nearTopExpected.offset,
    'a restored near-top place does not load an older page or shift the list',
    JSON.stringify({ olderRequests, nearTopAnchor, expected: nearTopExpected, state: nearTop }),
  );
  await owner.page.unroute(messagesPattern);

  await owner.page.setViewportSize({ width: 390, height: 844 });
  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.getByText(channelMarker).first().waitFor({ timeout: 20000 });
  await owner.page.waitForTimeout(500);
  const channelDrawer = await owner.page.getByRole('navigation', { name: 'Servers' }).boundingBox();
  note(
    !channelDrawer || channelDrawer.x + channelDrawer.width <= 1,
    'a phone refresh stays in the channel chat',
    JSON.stringify(channelDrawer),
  );
  await owner.page.setViewportSize({ width: 1440, height: 900 });

  let openDmResult = await api(owner.context, 'POST', '/api/dms', {
    userId: member.user.id,
  });
  let dmId = openDmResult.body?.dm?.id;
  if (!dmId) {
    // A standalone run has not accepted the friend request yet.
    await api(owner.context, 'POST', '/api/friends/accept', { userId: member.user.id });
    openDmResult = await api(owner.context, 'POST', '/api/dms', { userId: member.user.id });
    dmId = openDmResult.body?.dm?.id;
  }
  note(Boolean(dmId), 'a direct message is open for the refresh check', String(openDmResult.status));
  if (dmId) {
    const dmMarker = `DM scroll marker ${STAMP}`;
    await seedLongMessages(member, `/api/dms/${dmId}/messages`, dmMarker);
    await owner.page.goto(`${BASE}/dm/${dmId}`, { waitUntil: 'domcontentloaded' });
    await owner.page.getByText(dmMarker).first().waitFor({ timeout: 20000 });
    await owner.page.waitForTimeout(500);
    const dmScroll = await scrollSnapshot(owner.page, dmMarker);
    const dmStart = await dmScroll.state();
    await owner.page.reload({ waitUntil: 'domcontentloaded' });
    await owner.page.getByText(dmMarker).first().waitFor({ timeout: 20000 });
    await owner.page.waitForTimeout(600);
    const dmReloaded = await dmScroll.state();
    note(
      dmStart.max > 100 && dmReloaded.bottom <= 4 && dmReloaded.top > 0,
      'a direct message refresh stays at the newest message',
      JSON.stringify(dmReloaded),
    );
    await owner.page.waitForTimeout(1900);
    const dmBeforeLate = await dmScroll.state();
    await addLatePicture(dmScroll.list, 'row');
    await owner.page.waitForTimeout(1100);
    const dmLate = await dmScroll.state();
    note(
      dmLate.bottom <= 4 && dmLate.max >= dmBeforeLate.max + 300,
      'a late picture above the newest direct message keeps the bottom',
      JSON.stringify({ before: dmBeforeLate.max, after: dmLate }),
    );
    await owner.page.reload({ waitUntil: 'domcontentloaded' });
    await owner.page.getByText(dmMarker).first().waitFor({ timeout: 20000 });
    await owner.page.waitForTimeout(600);
    const dmAgain = await dmScroll.state();
    note(
      dmAgain.bottom <= 4 && dmAgain.top > 0,
      'the direct message stays at the newest message after the next refresh',
      JSON.stringify(dmAgain),
    );
    await dmScroll.list.evaluate((node) => {
      node.scrollTop = Math.min(220, Math.max(0, node.scrollHeight - node.clientHeight - 40));
    });
    await owner.page.waitForTimeout(500);
    const dmAnchorBefore = await dmScroll.anchor();
    await owner.page.reload({ waitUntil: 'domcontentloaded' });
    await owner.page.getByText(dmMarker).first().waitFor({ timeout: 20000 });
    await owner.page.waitForTimeout(700);
    const dmAnchorAfter = await dmScroll.anchor();
    note(
      Boolean(dmAnchorBefore.id) &&
        dmAnchorAfter.id === dmAnchorBefore.id &&
        Math.abs((dmAnchorAfter.offset ?? 0) - (dmAnchorBefore.offset ?? 0)) <= 2,
      'a direct message refresh restores an older scroll place',
      `${JSON.stringify(dmAnchorBefore)} -> ${JSON.stringify(dmAnchorAfter)}`,
    );
    await owner.page.waitForTimeout(1900);
    const dmBeforeAnchorLate = await dmScroll.state();
    await addLatePicture(dmScroll.list, 'top');
    await owner.page.waitForTimeout(1100);
    const dmAnchorLate = await dmScroll.anchor();
    const dmAnchorLateState = await dmScroll.state();
    note(
      dmAnchorLate.id === dmAnchorBefore.id &&
        Math.abs((dmAnchorLate.offset ?? 0) - (dmAnchorBefore.offset ?? 0)) <= 2 &&
        dmAnchorLateState.max >= dmBeforeAnchorLate.max + 300,
      'a late picture keeps the restored direct message place',
      `${JSON.stringify(dmAnchorBefore)} -> ${JSON.stringify(dmAnchorLate)}`,
    );
    await owner.page.setViewportSize({ width: 390, height: 844 });
    await owner.page.reload({ waitUntil: 'domcontentloaded' });
    await owner.page.getByText(dmMarker).first().waitFor({ timeout: 20000 });
    await owner.page.waitForTimeout(500);
    const dmDrawer = await owner.page.getByRole('navigation', { name: 'Servers' }).boundingBox();
    note(
      !dmDrawer || dmDrawer.x + dmDrawer.width <= 1,
      'a phone refresh stays in the direct message chat',
      JSON.stringify(dmDrawer),
    );
    await owner.page.setViewportSize({ width: 1440, height: 900 });
  } else {
    skip('direct message scroll checks', 'no direct message was opened');
  }
  await owner.page.unroute(SLOW_PICTURE);
}
