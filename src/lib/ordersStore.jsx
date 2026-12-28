import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { getDataSource } from "./firebase/config.js";
import { getFirebaseAuth } from "./firebase/app.js";
import { subscribeAllOrders, subscribeCustomerOrders, upsertOrder, patchCustomerOrderTrail } from "./firebase/repositories/orders.js";
import { uploadOrderProofFromDataUrl } from "./firebase/repositories/uploads.js";
import { createOrderViaApi } from "./createOrderApi.js";
import { isAdminAccount } from "./firebase/auth.js";
import { shouldExposeAdminSession } from "../auth/authSurface.js";
import {
  balanceAfterAllocation,
  getOrderLineItems,
  applyPaymentStatusToLineItem,
  buildStoredTrailAttachment,
  buildTrailAttachment,
  inferLineItemAfterAllocation,
  isPreorderOrder,
  itemNeedsBalanceProof,
  itemNeedsRefundDetails,
  itemRefundIsCompleted,
  pendingRefundAmountForLineItem,
  completedRefundAmountForLineItem,
  lineItemTrailLabel,
  migrateOrderStatus,
  migratePaymentStatus,
  normalizeLineItem,
  isDepositProofTrailEntry,
  trailEntryShowsAttachment,
  resolveOrderKind,
  resolveOrderKindForItem,
  syncOrderRollup,
  completedStatusHardStop,
  validateAllocationForStatus,
  findLatestAdminTrailAttachment,
  isSetLevelMergedAttachment,
  refundedAmountForOrder,
} from "../data/orderWorkflow.js";
import { formatPeso, roundMoney } from "./money.js";
import { localDateKey } from "./orderTimestamps.js";
import { calcPreorderPricing, getDepositPercent } from "./preorder.js";
import { makeOrderId, migrateLegacyOrderId, sortOrdersByOrderNo } from "./orderIds.js";
import {
  migrateInlineOrderProof,
  resolveOrderProofUrl,
  resolveProofAttachmentUrl,
  ensureTrailEntryAttachment,
  hydrateProofAttachment,
  storeOrderProof,
  storeBalanceProof,
  storeRefundProof,
  storeTrailEntryProof,
  stripOrderProofPayload,
  orderNeedsProofBackfill,
  orderHasLocalProofData,
  stageTrailProofBlob,
  prepareOrderProofsForEmail,
  isEmailInlineImageUrl,
} from "./orderProofStorage.js";
import { queueOrderAcknowledgement, queueOrderStatusEmail } from "./emailService.js";
import { resolveOrderStatusEmailTypeForCurrentState, resolveSharedStatusEmailType, ORDER_STATUS_EMAIL_LABELS } from "./orderEmailTriggers.js";
import { buildConsolidatedEmailOrder, buildLiveMergeWorkbook } from "./orderMergeSimulation.js";
import { getActionNotes, getEmailBodyOverride, getEmailSubjectOverride, getPreorderReminderConfig, getShowMessengerButton } from "./emailTemplatesStore.js";
import { buildOrderStatusEmail } from "./email/orderStatusEmail.js";
import { normalizeProofDataUrl } from "./imageCompression.js";
import { useInventory } from "./inventoryStore.jsx";

const STORAGE_KEY = "hobbyarena:orders";

function clearLegacyOrderStorage() {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(STORAGE_KEY);
  window.localStorage.removeItem("hobbyarena:orders-v");
}

function loadOrders() {
  if (getDataSource() === "firebase") return [];
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return sortOrdersByOrderNo(
      parsed.map((order) => normalizeOrder(migrateInlineOrderProof(order))),
    );
  } catch {
    return [];
  }
}

function persistOrders(orders) {
  if (getDataSource() === "firebase") return;
  if (typeof window === "undefined") return;
  const slim = orders.map(stripOrderProofPayload);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(slim));
  } catch (error) {
    console.warn("Could not persist orders:", error);
  }
}

function normalizeSeedOrders(orders) {
  return orders.map(normalizeOrder);
}

function inferOrderType(order) {
  return resolveOrderKind(order);
}

function normalizeOrder(order) {
  const migrated = migrateLegacyOrderId(order);
  const trail = migrated.trail?.length ? migrated.trail : [{
    id: `trail-${migrated.id}-0`,
    at: `${migrated.date}T12:00:00.000Z`,
    title: "Order recorded",
    status: migrated.status,
    payment: migrated.payment,
    note: "Order imported from seed data.",
  }];
  const type = inferOrderType(migrated);
  const payment = migratePaymentStatus(migrated.payment);
  const status = migrateOrderStatus(migrated.status);
  const lineItems = getOrderLineItems({ ...migrated, payment, status });
  const rollup = syncOrderRollup(lineItems);
  const qty = rollup.qty ?? migrated.qty ?? 1;
  const allocatedQty = rollup.allocatedQty ?? migrated.allocatedQty ?? 0;
  const fullSubtotal = migrated.fullSubtotal ?? migrated.total ?? 0;
  const balanceDue = rollup.balanceDue ?? migrated.balanceDue ?? balanceAfterAllocation({ ...migrated, payment, status, fullSubtotal, lineItems }, allocatedQty);
  const proofUrl = resolveOrderProofUrl(migrated);
  const trailWithAttachments = trail.map((entry) => {
    const withItem = entry.lineItemId
      ? entry
      : (lineItems.length === 1 && !entry.lineItemId
        ? { ...entry, lineItemId: lineItems[0].id, lineItemName: entry.lineItemName ?? lineItems[0].name }
        : entry);

    const withAttachment = ensureTrailEntryAttachment(withItem, migrated);
    if (!withAttachment.attachment || !trailEntryShowsAttachment(withAttachment)) {
      return withAttachment;
    }

    // Balance/refund proofs resolve to their own file only — never the deposit.
    const useDepositFallback = isDepositProofTrailEntry(withAttachment);
    const url = useDepositFallback
      ? (resolveProofAttachmentUrl(migrated, withAttachment) || proofUrl)
      : resolveProofAttachmentUrl(migrated, withAttachment);
    const hydratedAttachment = hydrateProofAttachment(withAttachment.attachment, url);
    return hydratedAttachment
      ? { ...withAttachment, attachment: hydratedAttachment }
      : withAttachment;
  });
  return {
    depositPercent: 30,
    ...migrated,
    payment: rollup.payment ?? payment,
    status: rollup.status ?? status,
    qty,
    allocatedQty,
    fullSubtotal,
    balanceDue,
    discount: roundMoney(Math.max(0, Number(migrated.discount) || 0)),
    lineItems,
    emails: migrated.emails?.length ? migrated.emails : [],
    manual: migrated.manual ?? false,
    hasProof: migrated.hasProof || Boolean(proofUrl),
    proofOfPayment: proofUrl,
    ...(type ? { type } : {}),
    trail: trailWithAttachments,
  };
}

export function isArchivedOrder(order) {
  return Boolean(order?.archivedAt);
}

export function isConsolidatedOrder(order) {
  return Boolean(String(order?.mergedSetId || "").trim());
}

/** Unseen activity on an order, including members of a consolidated set. */
export function orderHasUnseenActivity(order) {
  if (isArchivedOrder(order)) return false;
  if (order.notificationSeen === true) return false;
  // Customer-initiated updates (balance proof, refund details) explicitly re-flag
  if (order.notificationSeen === false) return true;
  // New checkouts awaiting verification (including mixed rollups / legacy without the flag)
  if (migratePaymentStatus(order.payment) === "Pending Verification") return true;
  if (getOrderLineItems(order).some((item) => migratePaymentStatus(item.payment) === "Pending Verification")) {
    return true;
  }
  return false;
}

/** Individual-order notification. Consolidated members keep the alert on the consolidated order. */
export function isUnseenOrder(order) {
  if (isConsolidatedOrder(order)) return false;
  return orderHasUnseenActivity(order);
}

export function countUnseenOrderAlerts(orders) {
  const list = orders || [];
  const unseenIndividuals = list.filter(isUnseenOrder).length;
  const unseenSets = new Set();
  for (const order of list) {
    if (!isConsolidatedOrder(order) || !orderHasUnseenActivity(order)) continue;
    unseenSets.add(String(order.mergedSetId).trim());
  }
  return unseenIndividuals + unseenSets.size;
}

function summarizeItems(cartItems) {
  const qty = cartItems.reduce((sum, item) => sum + item.quantity, 0);
  const label = cartItems
    .map((item) => (item.quantity > 1 ? `${item.name} ×${item.quantity}` : item.name))
    .join(", ");
  const hasPreorder = cartItems.some((item) => item.tag === "Pre-order");
  const hasStock = cartItems.some((item) => item.tag !== "Pre-order");
  let type = "In-stock";
  if (hasPreorder && hasStock) type = "Mixed";
  else if (hasPreorder) type = "Pre-order";
  return { qty, label, type };
}

function attachmentFromProof(proofUrl, label = "Proof of payment") {
  return buildTrailAttachment(proofUrl, label, "deposit");
}

function buildTrailEntry({
  title,
  status,
  payment,
  note,
  attachment,
  lineItemId,
  lineItemName,
  emailType,
  emailTo,
  emailLineItems,
  emailStatus,
}) {
  return {
    id: `trail-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
    title,
    status,
    payment,
    note: note || "",
    ...(attachment ? { attachment } : {}),
    ...(lineItemId ? { lineItemId, lineItemName } : {}),
    ...(emailType ? { emailType } : {}),
    ...(emailTo ? { emailTo } : {}),
    ...(emailLineItems?.length ? { emailLineItems } : {}),
    ...(emailStatus ? { emailStatus } : {}),
  };
}

function buildStatusEmailTrailEntry(emailType, orderEmail, lineItems, { ok, result, error }) {
  const items = Array.isArray(lineItems) ? lineItems : [];
  const primary = items[0];
  const payment = primary ? migratePaymentStatus(primary.payment) : "";
  const status = primary ? migrateOrderStatus(primary.status) : "";

  const emailLineItems = items.map((item) => ({
    lineItemId: item.id,
    lineItemName: item.name,
    quantity: item.quantity ?? 1,
    allocatedQty: Number(item.allocatedQty) || 0,
    payment: migratePaymentStatus(item.payment),
    status: migrateOrderStatus(item.status),
  }));

  const skipped = Boolean(result?.skipped);
  const verb = !ok ? "Failed" : skipped ? "Skipped" : "Sent";
  const title = orderEmail ? `Email ${verb} to ${orderEmail}` : `Email ${verb}`;

  const noteParts = [];
  if (!ok && error) noteParts.push(String(error));
  if (skipped && result?.skipReason) noteParts.push(String(result.skipReason));

  return buildTrailEntry({
    title,
    status: primary ? migrateOrderStatus(primary.status) : undefined,
    payment: primary ? migratePaymentStatus(primary.payment) : undefined,
    note: noteParts.join("\n"),
    emailType,
    emailTo: orderEmail,
    emailLineItems,
    emailStatus: ok ? (skipped ? "skipped" : "sent") : "failed",
  });
}

function mockOrderEmail(order, kind) {
  const subject = kind === "preorder"
    ? `Pre-order acknowledgement — ${order.id}`
    : `Purchase acknowledgement — ${order.id}`;
  const body = kind === "preorder"
    ? `Hi ${order.customer}, we received your pre-order ${order.id}. We'll confirm once payment is verified. Balance due: ${formatPeso(order.balanceDue ?? 0)}.`
    : `Hi ${order.customer}, thank you for your order ${order.id}. We'll confirm once we receive and verify your payment.`;
  return { id: `email-${Date.now()}`, at: new Date().toISOString(), subject, body, kind, status: "pending", provider: "resend" };
}

function emailPreviewFromPayload(payload) {
  if (!payload?.order || !payload?.emailType) return null;
  try {
    const content = buildOrderStatusEmail(payload.order, payload.emailType, {
      bodyOverride: payload.bodyOverride,
      subjectOverride: payload.subjectOverride,
      reminder: payload.reminder,
      showMessengerButton: payload.showMessengerButton,
      actionNotes: payload.actionNotes,
    });
    if (!content?.html) return null;
    return { subject: content.subject || "", html: content.html };
  } catch (error) {
    console.warn("[orders] Could not save the email preview:", error);
    return null;
  }
}

function buildStatusEmailRecord(emailType, orderEmail, { ok, result, error }) {
  const skipped = Boolean(result?.skipped);
  const label = ORDER_STATUS_EMAIL_LABELS[emailType] || emailType;
  return {
    id: `email-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    at: new Date().toISOString(),
    to: orderEmail,
    subject: label,
    body: label,
    kind: emailType,
    status: ok ? (skipped ? "skipped" : "sent") : "failed",
    provider: "resend",
    messageId: result?.messageId ?? null,
    error: ok ? (skipped ? result?.skipReason : undefined) : error,
    sentAt: ok && !skipped ? new Date().toISOString() : undefined,
  };
}

function notifyAdminEmailSent(detail) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("hobbyarena:email-sent", { detail }));
}


const OrdersContext = createContext(null);

export function OrdersProvider({ children }) {
  const firebaseEnabled = getDataSource() === "firebase";
  const [orders, setOrders] = useState(() => (firebaseEnabled ? [] : loadOrders()));
  const [ordersError, setOrdersError] = useState(null);
  const [ordersReady, setOrdersReady] = useState(!firebaseEnabled);
  const syncingRemote = useRef(false);
  const ordersRef = useRef(orders);
  const persistSeqRef = useRef(new Map());
  const placingOrderRef = useRef(false);
  const proofBackfillRef = useRef(new Set());

  const maybeBackfillOrderProofs = (remoteOrders) => {
    if (!firebaseEnabled) return;
    const pending = remoteOrders.filter((order) => {
      if (proofBackfillRef.current.has(order.id)) return false;
      return orderNeedsProofBackfill(order) && orderHasLocalProofData(order);
    });
    if (!pending.length) return;

    pending.forEach((order) => proofBackfillRef.current.add(order.id));
    pending.forEach((order) => {
      upsertOrder(order)
        .then((saved) => {
          if (!saved?.trail?.some((entry) => entry.attachment?.storageUrl)) return;
          setOrders((current) => current.map((row) => (row.id === saved.id ? { ...row, ...saved } : row)));
        })
        .catch((error) => {
          proofBackfillRef.current.delete(order.id);
          console.warn("[orders] Proof backfill failed:", order.id, error);
        });
    });
  };

  const { restockItems, decrementStockForCart } = useInventory();
  const restockRef = useRef(restockItems);
  const decrementRef = useRef(decrementStockForCart);
  useEffect(() => {
    restockRef.current = restockItems;
    decrementRef.current = decrementStockForCart;
  }, [restockItems, decrementStockForCart]);

  useEffect(() => {
    ordersRef.current = orders;
  }, [orders]);

  useEffect(() => {
    if (!firebaseEnabled) return;
    clearLegacyOrderStorage();
  }, [firebaseEnabled]);

  useEffect(() => {
    if (!firebaseEnabled) return undefined;

    const auth = getFirebaseAuth();
    if (!auth) return undefined;

    let unsubFirestore = null;

    const unsubAuth = onAuthStateChanged(auth, async (user) => {
      unsubFirestore?.();
      setOrdersReady(false);

      if (!user) {
        setOrders([]);
        setOrdersError(null);
        setOrdersReady(true);
        return;
      }

      try {
        const token = await user.getIdTokenResult();
        const admin = shouldExposeAdminSession({
          isAdmin: isAdminAccount(user.email, token.claims),
        });

        unsubFirestore = admin
          ? subscribeAllOrders(
              (remoteOrders) => {
                syncingRemote.current = true;
                setOrdersError(null);
                const normalized = remoteOrders.map((order) =>
                  normalizeOrder(migrateInlineOrderProof(order)),
                );
                setOrders(normalized);
                maybeBackfillOrderProofs(normalized);
                setOrdersReady(true);
                queueMicrotask(() => {
                  syncingRemote.current = false;
                });
              },
              (error) => {
                console.error("[orders] Admin Firestore sync failed:", error);
                setOrdersError(error?.message || "Could not load orders from Firestore.");
                setOrdersReady(true);
              },
            )
          : subscribeCustomerOrders(
              user.email,
              (remoteOrders) => {
                syncingRemote.current = true;
                setOrdersError(null);
                const normalized = remoteOrders.map((order) =>
                  normalizeOrder(migrateInlineOrderProof(order)),
                );
                setOrders(normalized);
                maybeBackfillOrderProofs(normalized);
                setOrdersReady(true);
                queueMicrotask(() => {
                  syncingRemote.current = false;
                });
              },
              (error) => {
                console.error("[orders] Customer Firestore sync failed:", error);
                setOrdersError(error?.message || "Could not load your orders from Firestore.");
                setOrdersReady(true);
              },
            );
      } catch (error) {
        console.error("[orders] Auth token failed:", error);
        setOrdersError(error?.message || "Could not verify account for order sync.");
        setOrdersReady(true);
      }
    });

    return () => {
      unsubAuth();
      unsubFirestore?.();
    };
  }, [firebaseEnabled]);

  useEffect(() => {
    if (firebaseEnabled) return;
    persistOrders(orders);
  }, [orders, firebaseEnabled]);

  const api = useMemo(() => {
    const persistOrder = (order) => {
      if (!firebaseEnabled || syncingRemote.current || placingOrderRef.current || !order?.id) return;
      const seq = (persistSeqRef.current.get(order.id) || 0) + 1;
      persistSeqRef.current.set(order.id, seq);
      upsertOrder(order)
        .then((saved) => {
          if (!saved?.id || persistSeqRef.current.get(order.id) !== seq) return;
          setOrders((current) => current.map((o) => (o.id === saved.id ? { ...o, ...saved } : o)));
        })
        .catch((error) => {
          console.error("[orders] Failed to persist order update:", order.id, error);
        });
    };

    const buildStatusEmailPayload = (order, lineItems, primaryItem, emailType) => {
      const rollup = syncOrderRollup(lineItems);
      const multi = lineItems.length > 1;
      const sumBalance = lineItems.reduce((sum, row) => sum + (row.balanceDue ?? 0), 0);
      const depositPercent = order.depositPercent ?? 30;
      const refundLines = lineItems.filter((row) => {
        if (emailType === "partial_refund_pending" || emailType === "full_refund_pending") {
          return itemNeedsRefundDetails(row) && !itemRefundIsCompleted(row);
        }
        if (emailType === "partial_refund_sent" || emailType === "full_refund_sent") {
          return itemRefundIsCompleted(row);
        }
        return true;
      });
      const sumRefund = refundLines.reduce((sum, row) => {
        const stored = Number(row.refundAmount);
        if (Number.isFinite(stored) && stored > 0) return sum + stored;
        if (itemRefundIsCompleted(row)) return sum + (completedRefundAmountForLineItem(row, depositPercent) || 0);
        return sum + (pendingRefundAmountForLineItem(row, depositPercent) || 0);
      }, 0);
      const primaryRefund = Number(primaryItem.refundAmount) > 0
        ? Number(primaryItem.refundAmount)
        : (itemRefundIsCompleted(primaryItem)
          ? completedRefundAmountForLineItem(primaryItem, depositPercent)
          : pendingRefundAmountForLineItem(primaryItem, depositPercent));
      const sumAllocated = lineItems.reduce((sum, row) => sum + (row.allocatedQty ?? 0), 0);
      const sumQty = lineItems.reduce((sum, row) => sum + (row.quantity ?? 1), 0);
      const serializedLineItems = lineItems.map((item) => ({
        id: item.id,
        name: item.name,
        quantity: item.quantity ?? 1,
        price: item.price ?? 0,
        lineTotal: item.lineTotal ?? 0,
        ...(Number(item.discountPercent) > 0
          ? { discountPercent: Math.min(100, Number(item.discountPercent) || 0) }
          : {}),
        tag: item.tag ?? "",
        payment: item.payment ?? "",
        status: item.status ?? "",
        balanceDue: item.balanceDue ?? 0,
        refundAmount: item.refundAmount ?? 0,
        allocatedQty: item.allocatedQty ?? 0,
        depositPaid: item.depositPaid ?? 0,
        creditAmount: item.creditAmount ?? 0,
        ...(item.depositReceived != null ? { depositReceived: item.depositReceived } : {}),
        ...(item.balanceReceived != null ? { balanceReceived: item.balanceReceived } : {}),
      }));

      const latestAttachment = findLatestAdminTrailAttachment(order, primaryItem.id);
      // Prefer https Storage URLs; allow data:image so HTML can render the image inline.
      // Plain-text emails never dump base64 (handled in the template).
      const statusAttachment = latestAttachment
        ? {
          label: latestAttachment.label || "Attachment",
          url: isEmailInlineImageUrl(latestAttachment.url) ? latestAttachment.url : "",
          type: latestAttachment.type || "image",
        }
        : null;

      return {
        emailType,
        bodyOverride: getEmailBodyOverride(emailType),
        subjectOverride: getEmailSubjectOverride(emailType),
        reminder: getPreorderReminderConfig(),
        showMessengerButton: getShowMessengerButton(emailType),
        actionNotes: getActionNotes(emailType),
        order: {
          id: order.id,
          customer: order.customer,
          email: order.email,
          phone: order.phone,
          type: order.type,
          payment: rollup.payment ?? primaryItem.payment,
          status: rollup.status ?? primaryItem.status,
          total: order.total,
          balanceDue: multi ? sumBalance : (primaryItem.balanceDue ?? rollup.balanceDue ?? order.balanceDue),
          refundAmount: multi ? sumRefund : (primaryRefund || 0),
          allocatedQty: multi ? sumAllocated : (primaryItem.allocatedQty ?? rollup.allocatedQty ?? order.allocatedQty),
          qty: multi ? sumQty : (primaryItem.quantity ?? order.qty),
          depositPercent: order.depositPercent ?? 30,
          date: order.date,
          items: order.items,
          lineItems: serializedLineItems,
          updatedLineItem: multi ? null : {
            id: primaryItem.id,
            name: primaryItem.name,
            quantity: primaryItem.quantity ?? 1,
            price: primaryItem.price ?? 0,
            lineTotal: primaryItem.lineTotal ?? 0,
            ...(Number(primaryItem.discountPercent) > 0
              ? { discountPercent: Math.min(100, Number(primaryItem.discountPercent) || 0) }
              : {}),
            tag: primaryItem.tag,
            payment: primaryItem.payment,
            status: primaryItem.status,
            balanceDue: primaryItem.balanceDue ?? 0,
            refundAmount: primaryRefund || 0,
            allocatedQty: primaryItem.allocatedQty ?? 0,
            depositPaid: primaryItem.depositPaid ?? 0,
            creditAmount: primaryItem.creditAmount ?? 0,
          },
          ...(statusAttachment ? { statusAttachment } : {}),
          ...(order.mergedSetId ? { mergedSetId: String(order.mergedSetId) } : {}),
        },
      };
    };

    const recordStatusEmailResult = (order, emailType, lineItems, { ok, result, error }, emailPreview = null) => {
      const record = buildStatusEmailRecord(emailType, order.email, { ok, result, error });
      const trailEntry = {
        ...buildStatusEmailTrailEntry(emailType, order.email, lineItems, { ok, result, error }),
        ...(emailPreview?.html ? { emailPreview } : {}),
      };
      setOrders((current) => {
        let updated = null;
        const next = current.map((row) => {
          if (row.id !== order.id) return row;
          updated = {
            ...row,
            emails: [...(row.emails || []), record],
            trail: [...(row.trail || []), trailEntry],
          };
          return updated;
        });
        if (updated) persistOrder(updated);
        return next;
      });

      notifyAdminEmailSent({
        ok,
        to: order.email,
        emailType,
        messageId: result?.messageId ?? null,
        skipped: Boolean(result?.skipped),
        skipReason: result?.skipReason || null,
        error: ok ? null : error,
      });

      if (!ok) {
        console.warn("[orders] Status email failed:", emailType, error);
        return;
      }
      if (result?.skipped) {
        console.warn("[orders] Status email skipped (Resend test mode):", emailType, result?.skipReason);
        return;
      }
      console.info("[orders] Status email sent:", emailType, "to", order.email, result?.messageId);
    };

    const dispatchStatusEmail = (order, payload) => new Promise((resolve, reject) => {
      queueOrderStatusEmail(payload, ({ ok, result, error }) => {
        recordStatusEmailResult(
          order,
          payload.emailType,
          payload.order?.lineItems ?? [],
          { ok, result, error },
          emailPreviewFromPayload(payload),
        );
        if (!ok) reject(new Error(error || "Email failed."));
        else resolve(result);
      });
    });

    const sendOrderStatusEmail = async (orderId, lineItemIds, sourceOrder) => {
      let order = sourceOrder || ordersRef.current.find((row) => row.id === orderId);
      if (!order) throw new Error("Order not found.");

      const ids = Array.isArray(lineItemIds) ? lineItemIds.filter(Boolean) : [];
      if (!ids.length) throw new Error("Select at least one line item.");

      const allItems = getOrderLineItems(order);
      const selected = allItems.filter((item) => ids.includes(item.id));
      if (!selected.length) throw new Error("Selected line items were not found on this order.");

      const emailType = resolveOrderStatusEmailTypeForCurrentState(selected[0]);
      if (!emailType) {
        throw new Error("No status email template matches the selected item's current payment/status.");
      }

      // Upload pending attachments first so the email can embed an https image inline.
      if (firebaseEnabled) {
        try {
          const pending = orderNeedsProofBackfill(order) || orderHasLocalProofData(order);
          const saved = await prepareOrderProofsForEmail(order);
          order = saved;
          setOrders((current) => current.map((row) => (row.id === saved.id ? { ...row, ...saved } : row)));
          if (pending) persistOrder(saved);
        } catch (error) {
          console.warn("[orders] Could not upload proofs before status email:", error);
        }
      }

      const payload = buildStatusEmailPayload(order, selected, selected[0], emailType);
      return dispatchStatusEmail(order, payload);
    };

    const resolveConsolidatedAttachment = async (orderId, attachment) => {
      if (!attachment) return null;
      const rawUrl = attachment.url || attachment.dataUrl || "";
      if (!rawUrl) return null;
      const type = attachment.type
        || (/pdf/i.test(rawUrl) || /\.pdf$/i.test(attachment.name || attachment.label || "") ? "pdf" : "image");
      const label = attachment.name || attachment.label || "Attachment";
      if (rawUrl.startsWith("data:") && firebaseEnabled) {
        try {
          const storageUrl = await uploadOrderProofFromDataUrl(orderId, rawUrl, label);
          return { label, url: storageUrl, type };
        } catch (error) {
          console.warn("[orders] Could not upload consolidated email attachment:", error);
          return { label, url: rawUrl, type };
        }
      }
      return { label, url: rawUrl, type };
    };

    const persistableMergedAttachment = (attachment) => {
      if (!attachment?.url) return null;
      const persistable = String(attachment.url).startsWith("http")
        ? attachment
        : (!firebaseEnabled && String(attachment.url).startsWith("data:") ? attachment : null);
      if (!persistable) return null;
      return { ...persistable, source: "consolidated" };
    };

    const applyMergedEmailExtras = (list, note, attachment, at) => {
      const idSet = new Set(list.map((order) => order.id));
      const persistAttachment = persistableMergedAttachment(attachment);
      setOrders((current) => {
        const next = current.map((row) => {
          if (!idSet.has(row.id)) return row;
          const previousUrl = row.mergedEmailAttachment?.url || "";
          const nextUrl = persistAttachment?.url || "";
          const attachmentChanged = Boolean(nextUrl) && nextUrl !== previousUrl;
          const trailEntry = attachmentChanged
            ? buildTrailEntry({
              title: "Attachment uploaded",
              status: row.status,
              payment: row.payment,
              note: persistAttachment.label || "Attachment",
              attachment: buildTrailAttachment(nextUrl, persistAttachment.label || "Attachment", "admin"),
            })
            : null;
          const updated = {
            ...row,
            mergedEmailNote: note,
            mergedEmailAttachment: persistAttachment,
            mergedEmailSavedAt: at,
            ...(trailEntry ? { trail: [...(row.trail || []), trailEntry] } : {}),
          };
          persistOrder(updated);
          return updated;
        });
        return next;
      });
    };

    const saveConsolidatedEmailExtras = async (orders, extras = {}) => {
      const list = (orders || []).filter(Boolean);
      if (!list.length) throw new Error("No orders to save.");
      const note = String(extras.note ?? "").trim();
      const attachment = await resolveConsolidatedAttachment(list[0].id, extras.attachment || null);
      const persisted = persistableMergedAttachment(attachment);
      if (extras.attachment && !persisted) {
        throw new Error("Could not save the attachment. Try the file again.");
      }
      const at = new Date().toISOString();
      applyMergedEmailExtras(list, note, attachment, at);
      return { note, attachment: persisted, savedAt: at };
    };

    const sendConsolidatedAllocationEmail = async (orders, extras = {}) => {
      const list = (orders || []).filter(Boolean);
      if (!list.length) throw new Error("No orders to email.");
      const primary = list[0];
      if (!primary.email) throw new Error("Customer email is missing.");
      const workbook = extras.workbook || buildLiveMergeWorkbook(list);
      const note = String(extras.note ?? primary.mergedEmailNote ?? "").trim();
      const includeAttachment = extras.includeAttachment === true;
      const fallbackAttachment = isSetLevelMergedAttachment(primary.mergedEmailAttachment)
        ? primary.mergedEmailAttachment
        : null;
      const chosenAttachment = includeAttachment ? (extras.attachment || fallbackAttachment) : null;
      const attachment = chosenAttachment
        ? await resolveConsolidatedAttachment(primary.id, chosenAttachment)
        : null;
      const persistAttachment = persistableMergedAttachment(attachment);
      const consolidatedPayload = () => ({
        emailType: "consolidated_allocation",
        bodyOverride: getEmailBodyOverride("consolidated_allocation"),
        subjectOverride: getEmailSubjectOverride("consolidated_allocation"),
        reminder: getPreorderReminderConfig(),
        showMessengerButton: getShowMessengerButton("consolidated_allocation"),
        actionNotes: getActionNotes("consolidated_allocation"),
        order: {
          ...buildConsolidatedEmailOrder(list, workbook),
          ...(note ? { notes: note } : {}),
          ...(attachment ? { statusAttachment: attachment } : {}),
        },
      });
      let payload;
      if (list.length === 1 && !extras.keepConsolidated) {
        const only = list[0];
        const emailedLines = Array.isArray(workbook?.orderDetails) ? workbook.orderDetails : [];
        const types = emailedLines.length
          ? emailedLines.map((line) => resolveOrderStatusEmailTypeForCurrentState({
            payment: line.payment,
            status: line.status,
            tag: line.tag || line.kind,
          }))
          : getOrderLineItems(only).map((item) => resolveOrderStatusEmailTypeForCurrentState(item));
        if (!types.some(Boolean)) {
          throw new Error("No status email matches this order's payment and status.");
        }
        const statusEmailType = resolveSharedStatusEmailType(types) || "";
        const built = buildConsolidatedEmailOrder(list, workbook);
        const orderId = String(only.id || "").trim();
        payload = {
          emailType: "individual_order",
          bodyOverride: getEmailBodyOverride("individual_order"),
          subjectOverride: getEmailSubjectOverride("individual_order"),
          reminder: getPreorderReminderConfig(),
          showMessengerButton: getShowMessengerButton("individual_order"),
          actionNotes: getActionNotes("individual_order"),
          order: {
            ...built,
            id: orderId,
            statusEmailType,
            consolidated: {
              ...built.consolidated,
              id: orderId,
              orderIds: orderId ? [orderId] : built.consolidated?.orderIds,
              statusEmailType,
            },
            ...(note ? { notes: note } : {}),
            ...(attachment ? { statusAttachment: attachment } : {}),
          },
        };
      } else {
        payload = consolidatedPayload();
      }
      const sentPreview = emailPreviewFromPayload(payload);
      const sentType = payload.emailType;
      const sentLabel = sentType === "consolidated_allocation"
        ? "Consolidated email"
        : sentType === "individual_order"
          ? (ORDER_STATUS_EMAIL_LABELS[payload.order.statusEmailType] || "Individual order")
          : (ORDER_STATUS_EMAIL_LABELS[sentType] || "Status email");
      return new Promise((resolve, reject) => {
        queueOrderStatusEmail(payload, ({ ok, result, error }) => {
          const at = new Date().toISOString();
          const idSet = new Set(list.map((order) => order.id));
          setOrders((current) => {
            const next = current.map((row) => {
              if (!idSet.has(row.id)) return row;
              const source = list.find((order) => order.id === row.id) || row;
              const record = { ...buildStatusEmailRecord(sentType, source.email, { ok, result, error }), at };
              const setId = String(source.mergedSetId || primary.mergedSetId || "").trim();
              const verb = !ok ? "Failed" : result?.skipped ? "Skipped" : "Sent";
              const trailEntry = {
                ...buildStatusEmailTrailEntry(
                  sentType,
                  source.email,
                  getOrderLineItems(source),
                  { ok, result, error },
                ),
                at,
                title: source.email
                  ? `${sentLabel} ${verb} to ${source.email}`
                  : `${sentLabel} ${verb}`,
                note: [
                  sentType === "consolidated_allocation"
                    ? (setId ? `Sent as consolidated order ${setId}.` : "Sent as a consolidated order email.")
                    : `Sent for ${source.id}.`,
                  note,
                ].filter(Boolean).join(" "),
                ...(setId ? { mergedSetId: setId } : {}),
                ...(sentPreview?.html ? { emailPreview: sentPreview } : {}),
                ...(persistAttachment
                  ? { attachment: buildTrailAttachment(persistAttachment.url, persistAttachment.label, "consolidated") }
                  : {}),
              };
              const updated = {
                ...row,
                emails: [...(row.emails || []), record],
                trail: [...(row.trail || []), trailEntry],
                mergedEmailNote: note,
                ...(includeAttachment
                  ? { mergedEmailAttachment: persistAttachment || row.mergedEmailAttachment || null }
                  : {}),
                mergedEmailSavedAt: at,
              };
              persistOrder(updated);
              return updated;
            });
            return next;
          });
          notifyAdminEmailSent({
            ok,
            to: primary.email,
            emailType: sentType,
            statusEmailType: payload.order.statusEmailType || "",
            includedAttachment: Boolean(includeAttachment && persistAttachment),
            attachmentName: includeAttachment ? (persistAttachment?.label || "") : "",
            messageId: result?.messageId ?? null,
            skipped: Boolean(result?.skipped),
            skipReason: result?.skipReason || null,
            error: ok ? null : error,
          });
          if (!ok) reject(new Error(error || "Email failed."));
          else resolve({ ...(result || {}), persistedAttachment: includeAttachment ? persistAttachment : null });
        });
      });
    };

    const placeOrder = async (payload) => {
      // Firebase path: trusted API validates catalog prices, rate limits, and guest captcha.
      if (firebaseEnabled) {
        placingOrderRef.current = true;
        try {
          const proofUrl = payload.proofOfPayment
            ? await normalizeProofDataUrl(payload.proofOfPayment)
            : null;
          const saved = await createOrderViaApi({
            ...payload,
            proofOfPayment: proofUrl,
          });
          const emailKind = saved.type === "Pre-order" ? "preorder" : "purchase";
          const acknowledgement = mockOrderEmail(
            { ...saved, customer: saved.customer, balanceDue: saved.balanceDue },
            emailKind,
          );
          const created = {
            ...saved,
            emails: [acknowledgement],
            proofOfPayment: proofUrl || null,
          };
          setOrders((current) => [created, ...current]);
          console.info("[orders] Saved via create-order API:", created.id);
          if (proofUrl) {
            queueMicrotask(() => storeOrderProof(created.id, proofUrl));
          }
          queueOrderAcknowledgement(created, ({ ok, result, error }) => {
            setOrders((current) => current.map((o) => {
              if (o.id !== created.id || !o.emails?.length) return o;
              const emails = [...o.emails];
              const skipped = Boolean(result?.customerSkipped);
              emails[0] = {
                ...emails[0],
                status: ok ? (skipped ? "skipped" : "sent") : "failed",
                provider: "resend",
                messageId: result?.customerMessageId ?? null,
                error: ok ? (skipped ? result?.customerSkipReason : undefined) : error,
                sentAt: ok && !skipped ? new Date().toISOString() : undefined,
              };
              return { ...o, emails };
            }));
          });
          return created;
        } catch (error) {
          console.error("[orders] create-order API failed:", error);
          throw error;
        } finally {
          placingOrderRef.current = false;
        }
      }

      const prev = ordersRef.current;
      const summarized = summarizeItems(payload.cartItems);
      const type = payload.type ?? summarized.type;
      const { qty, label } = summarized;
      const id = makeOrderId(prev);
      const initialPayment = payload.initialPayment ?? "Pending Verification";
      const initialStatus = payload.initialStatus ?? "Pending Verification";
      const emailKind = type === "Pre-order" ? "preorder" : "purchase";
      const acknowledgement = mockOrderEmail(
        { ...payload, id, customer: payload.customer, balanceDue: payload.balanceDue },
        emailKind,
      );
      const proofUrl = payload.proofOfPayment
        ? await normalizeProofDataUrl(payload.proofOfPayment)
        : null;

      let orderDiscount = 0;
      const lineItems = payload.cartItems.map((item) => {
        const isPreorder = item.tag === "Pre-order";
        const quantity = item.quantity ?? 1;
        const price = Math.max(0, Number(item.price) || 0);
        const rawPct = Number(item.discountPercent);
        const discountPercent = payload.manual && Number.isFinite(rawPct) && rawPct > 0
          ? Math.min(100, rawPct)
          : 0;
        const effectiveUnit = discountPercent > 0
          ? roundMoney(price * (1 - discountPercent / 100))
          : price;
        const listLineTotal = roundMoney(price * quantity);
        const lineTotal = roundMoney(effectiveUnit * quantity);
        orderDiscount = roundMoney(orderDiscount + (listLineTotal - lineTotal));
        let depositPaid;
        let balanceDueLine;
        if (isPreorder) {
          const { deposit, balance } = calcPreorderPricing(
            effectiveUnit,
            getDepositPercent(item),
          );
          depositPaid = roundMoney(deposit * quantity);
          balanceDueLine = roundMoney(balance * quantity);
        } else {
          depositPaid = lineTotal;
          balanceDueLine = 0;
        }
        return normalizeLineItem({
          id: item.id,
          name: item.name,
          quantity,
          price,
          cost: item.cost ?? 0,
          lineTotal,
          ...(discountPercent > 0 ? { discountPercent } : {}),
          tag: item.tag,
          line: item.line,
          image: item.image || null,
          payment: initialPayment,
          status: initialStatus,
          allocatedQty: 0,
          depositPaid,
          balanceDue: balanceDueLine,
          ...(isPreorder ? { depositPercent: getDepositPercent(item) } : {}),
        }, { payment: initialPayment, status: initialStatus });
      });

      const order = {
        id,
        customer: payload.customer,
        email: payload.email,
        phone: payload.phone,
        type,
        items: label,
        lineItems,
        qty,
        subtotal: payload.subtotal,
        shippingFee: payload.shippingFee,
        total: payload.total,
        fullSubtotal: payload.fullSubtotal ?? payload.subtotal,
        discount: orderDiscount,
        balanceDue: payload.balanceDue ?? 0,
        depositPercent: payload.depositPercent ?? 30,
        allocatedQty: 0,
        payment: initialPayment,
        status: initialStatus,
        fulfillment: payload.fulfillment,
        region: payload.fulfillment === "pickup" ? null : payload.region,
        address: payload.fulfillment === "pickup" ? null : payload.address,
        notes: payload.notes || "",
        proofOfPayment: proofUrl,
        hasProof: Boolean(proofUrl),
        guest: Boolean(payload.guest),
        userId: payload.userId || null,
        date: localDateKey(),
        createdAt: new Date().toISOString(),
        notificationSeen: false,
        manual: Boolean(payload.manual),
        emails: [acknowledgement],
        trail: lineItems.map((item, index) =>
          buildTrailEntry({
            title: payload.manual ? "Order created by admin" : "Order purchased",
            status: initialStatus,
            payment: initialPayment,
            lineItemId: item.id,
            lineItemName: lineItemTrailLabel(item),
            note: payload.manual
              ? (payload.notes?.trim() || "Manually entered by staff.")
              : "Customer placed order and uploaded proof of payment.",
            attachment: proofUrl
              ? (index === 0
                ? attachmentFromProof(proofUrl)
                : { label: "Proof of payment", type: "image", stored: true, kind: "deposit" })
              : undefined,
          }),
        ),
      };

      let created = { ...order, ...syncOrderRollup(lineItems) };
      setOrders((current) => [order, ...current]);
      if (proofUrl) storeOrderProof(id, proofUrl);

      queueOrderAcknowledgement(created, ({ ok, result, error }) => {
        setOrders((current) => current.map((o) => {
          if (o.id !== created.id || !o.emails?.length) return o;
          const emails = [...o.emails];
          const skipped = Boolean(result?.customerSkipped);
          emails[0] = {
            ...emails[0],
            status: ok ? (skipped ? "skipped" : "sent") : "failed",
            provider: "resend",
            messageId: result?.customerMessageId ?? null,
            error: ok ? (skipped ? result?.customerSkipReason : undefined) : error,
            sentAt: ok && !skipped ? new Date().toISOString() : undefined,
          };
          return { ...o, emails };
        }));
      });

      return created;
    };

    const updateOrder = (id, patch) => {
      setOrders((prev) => {
        const next = prev.map((o) => (o.id === id ? { ...o, ...patch } : o));
        const updated = next.find((o) => o.id === id);
        if (updated) persistOrder(updated);
        return next;
      });
    };

    const setPaymentAndStatus = async (
      id,
      payment,
      status,
      lineItemId = null,
      note = "",
      attachment,
      draftAllocatedQty = undefined,
      draftRefundAmount = undefined,
      draftAmountReceived = undefined,
      mergedAllocation = undefined,
    ) => {
      let resolvedAttachment = attachment;
      if (attachment?.url) {
        const compressedUrl = await normalizeProofDataUrl(attachment.url);
        let url = compressedUrl;
        if (firebaseEnabled && String(compressedUrl).startsWith("data:")) {
          try {
            url = await uploadOrderProofFromDataUrl(id, compressedUrl, attachment.label || "Attachment");
          } catch (error) {
            console.warn("[orders] Could not upload status attachment:", error);
          }
        }
        resolvedAttachment = {
          ...attachment,
          url,
          ...(String(url).startsWith("http") ? { storageUrl: url } : {}),
        };
      }

      setOrders((prev) => {
        let persisted = null;
        const next = prev.map((o) => {
          if (o.id !== id) return o;
          const items = getOrderLineItems(o);
          const targetId = lineItemId ?? (items.length === 1 ? items[0].id : null);
          if (!targetId) return o;

          const prevItem = items.find((item) => item.id === targetId);
          if (!prevItem) return o;
          if (completedStatusHardStop(prevItem.status, status)) return o;

          const lineItems = items.map((item) =>
            item.id === targetId
              ? applyPaymentStatusToLineItem(
                item,
                payment,
                status,
                draftAllocatedQty,
                draftRefundAmount,
                draftAmountReceived,
              )
              : item,
          );
          const targetItem = lineItems.find((item) => item.id === targetId);

          const statusUnchanged = migrateOrderStatus(prevItem.status) === migrateOrderStatus(status);
          const paymentUnchanged = prevItem.payment === payment;
          const allocUnchanged = draftAllocatedQty === undefined
            || (targetItem.allocatedQty ?? 0) === (prevItem.allocatedQty ?? 0);
          const refundUnchanged = draftRefundAmount === undefined
            || (targetItem.refundAmount ?? 0) === (prevItem.refundAmount ?? 0);
          const creditUnchanged = (targetItem.creditAmount ?? 0) === (prevItem.creditAmount ?? 0);
          const receivedUnchanged = draftAmountReceived === undefined
            || (
              (targetItem.depositReceived ?? prevItem.depositReceived) === (prevItem.depositReceived)
              && (targetItem.balanceReceived ?? prevItem.balanceReceived) === (prevItem.balanceReceived)
            );
          if (
            statusUnchanged
            && paymentUnchanged
            && allocUnchanged
            && refundUnchanged
            && creditUnchanged
            && receivedUnchanged
          ) return o;

          const allocationCheck = validateAllocationForStatus(targetItem, status);
          if (!allocationCheck.ok) return o;

          // Units (sealed stock and capped pre-order slots) are committed at checkout.
          // Keep them off the shelf for every post-submit status. Return only when the
          // line is cancelled — Unpaid/Rejected — whether that is set on payment or status.
          {
            const wasReleased = Boolean(prevItem.stockReleased);
            const pay = migratePaymentStatus(payment);
            const st = migrateOrderStatus(status);
            const nowCancelled = pay === "Unpaid" || pay === "Rejected" || st === "Unpaid";
            const qty = targetItem.quantity ?? prevItem.quantity ?? 1;
            if (nowCancelled && !wasReleased) {
              queueMicrotask(() => restockRef.current?.([{ id: targetItem.id, quantity: qty }]));
              targetItem.stockReleased = true;
            } else if (!nowCancelled && wasReleased) {
              queueMicrotask(() => decrementRef.current?.([{ id: targetItem.id, quantity: qty, tag: targetItem.tag }]));
              targetItem.stockReleased = false;
            }
          }

          let title = "Order updated";
          if (payment !== prevItem.payment && status !== prevItem.status) {
            title = `Payment → ${payment} · Status → ${status}`;
          } else if (payment !== prevItem.payment) {
            title = `Payment → ${payment}`;
          } else {
            title = `Status → ${status}`;
          }

          const seen = true;
          const rollup = syncOrderRollup(lineItems);
          const trailEntry = buildTrailEntry({
            title,
            status: targetItem.status,
            payment: targetItem.payment,
            note,
            attachment: resolvedAttachment,
            lineItemId: targetId,
            lineItemName: lineItemTrailLabel(targetItem),
          });
          if (resolvedAttachment?.url) {
            storeTrailEntryProof(o.id, trailEntry.id, resolvedAttachment.url);
          }
          const updated = {
            ...o,
            lineItems,
            ...rollup,
            ...(mergedAllocation ? { mergedAllocation } : {}),
            refundAmount: refundedAmountForOrder({ ...o, lineItems }),
            notificationSeen: seen,
            trail: [...o.trail, trailEntry],
          };

          persisted = updated;
          return updated;
        });

        if (persisted) persistOrder(persisted);
        return next;
      });
    };

    const setStatus = (id, status, note = "") =>
      setOrders((prev) => {
        let persisted = null;
        const next = prev.map((o) => {
          if (o.id !== id) return o;
          const updated = {
            ...o,
            status,
            notificationSeen: true,
            trail: [
              ...o.trail,
              buildTrailEntry({ title: `Status → ${status}`, status, payment: o.payment, note }),
            ],
          };
          persisted = updated;
          return updated;
        });
        if (persisted) persistOrder(persisted);
        return next;
      });

    const setPayment = (id, payment, note = "") =>
      setOrders((prev) => {
        let persisted = null;
        const next = prev.map((o) => {
          if (o.id !== id) return o;
          const seen = true;
          const updated = {
            ...o,
            payment,
            notificationSeen: seen,
            trail: [
              ...o.trail,
              buildTrailEntry({ title: `Payment → ${payment}`, status: o.status, payment, note }),
            ],
          };
          persisted = updated;
          return updated;
        });
        if (persisted) persistOrder(persisted);
        return next;
      });

    const addTrailEntry = (id, entry) =>
      setOrders((prev) => {
        let persisted = null;
        const next = prev.map((o) => {
          if (o.id !== id) return o;
          const items = getOrderLineItems(o);
          const lineItem = entry.lineItemId
            ? items.find((item) => item.id === entry.lineItemId)
            : null;
          const nextLineItems = entry.status || entry.payment
            ? items.map((item) => {
                if (entry.lineItemId && item.id !== entry.lineItemId) return item;
                if (entry.lineItemId || items.length === 1) {
                  return {
                    ...item,
                    ...(entry.status ? { status: entry.status } : {}),
                    ...(entry.payment ? { payment: entry.payment } : {}),
                  };
                }
                return item;
              })
            : items;

          const updated = {
            ...o,
            lineItems: nextLineItems,
            ...(entry.status || entry.payment ? syncOrderRollup(nextLineItems) : {}),
            trail: [
              ...o.trail,
              buildTrailEntry({
                title: entry.title,
                status: entry.status ?? o.status,
                payment: entry.payment ?? o.payment,
                note: entry.note,
                attachment: entry.attachment,
                lineItemId: entry.lineItemId ?? (items.length === 1 ? items[0].id : undefined),
                lineItemName: entry.lineItemName ?? (lineItem ? lineItemTrailLabel(lineItem) : undefined),
              }),
            ],
          };
          persisted = updated;
          return updated;
        });
        if (persisted) persistOrder(persisted);
        return next;
      });

    const markOrderSeen = (id) =>
      setOrders((prev) => {
        const next = prev.map((o) => (o.id === id ? { ...o, notificationSeen: true } : o));
        const updated = next.find((o) => o.id === id);
        if (updated) persistOrder(updated);
        return next;
      });

    const markAllOrdersSeen = () =>
      setOrders((prev) => {
        const toPersist = prev.filter(orderHasUnseenActivity);
        const next = prev.map((o) => (orderHasUnseenActivity(o) ? { ...o, notificationSeen: true } : o));
        toPersist.forEach((order) => persistOrder({ ...order, notificationSeen: true }));
        return next;
      });

    const setAllocation = (id, allocatedQty, lineItemId = null, note = "") =>
      setOrders((prev) => {
        let persisted = null;
        const next = prev.map((o) => {
          if (o.id !== id) return o;
          const items = getOrderLineItems(o);
          const targetId = lineItemId ?? items.find((item) => resolveOrderKindForItem(item) === "Pre-order")?.id ?? items[0]?.id;
          if (!targetId) return o;

          const prevItem = items.find((item) => item.id === targetId);
          if (!prevItem) return o;

          const lineItems = items.map((item) =>
            item.id === targetId ? inferLineItemAfterAllocation(item, allocatedQty) : item,
          );
          const targetItem = lineItems.find((item) => item.id === targetId);

          const updated = {
            ...o,
            lineItems,
            ...syncOrderRollup(lineItems),
            notificationSeen: true,
            trail: [
              ...o.trail,
              buildTrailEntry({
                title: `Allocation → ${targetItem.allocatedQty}/${targetItem.quantity ?? 1}`,
                status: targetItem.status,
                payment: targetItem.payment,
                lineItemId: targetId,
                lineItemName: lineItemTrailLabel(targetItem),
                note: note || `Stock allocated for ${targetItem.allocatedQty} of ${targetItem.quantity ?? 1} unit(s).`,
              }),
            ],
          };

          persisted = updated;
          return updated;
        });
        if (persisted) persistOrder(persisted);
        return next;
      });

    const submitBalanceProof = async (orderId, lineItemId, proofDataUrl, customerEmail, submittedAt) => {
      const normalizedEmail = String(customerEmail || "").trim().toLowerCase();
      if (!normalizedEmail) throw new Error("Sign in to upload proof of payment.");

      const order = ordersRef.current.find((o) => o.id === orderId);
      if (!order || order.email?.toLowerCase() !== normalizedEmail) {
        throw new Error("Order not found.");
      }

      const lineIds = (Array.isArray(lineItemId) ? lineItemId : [lineItemId]).filter(Boolean);
      const items = getOrderLineItems(order);
      const dueItems = lineIds
        .map((id) => items.find((entry) => entry.id === id))
        .filter((entry) => entry && itemNeedsBalanceProof(entry));
      if (!dueItems.length) {
        throw new Error("Balance payment proof is not required for this item right now.");
      }
      if (!proofDataUrl?.startsWith("data:")) {
        throw new Error("Please upload an image or PDF receipt.");
      }

      const normalizedProof = await normalizeProofDataUrl(proofDataUrl);
      const stampedAt = submittedAt || new Date().toISOString();
      const additions = [];

      for (const item of dueItems) {
        const proofId = `bp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        if (!firebaseEnabled) {
          if (!storeBalanceProof(orderId, item.id, normalizedProof, proofId)) {
            throw new Error("Could not save proof file. Try a smaller image.");
          }
        } else {
          storeBalanceProof(orderId, item.id, normalizedProof, proofId);
        }

        const priorCount = (order.trail ?? []).filter(
          (entry) => entry.lineItemId === item.id
            && entry.attachment?.kind === "balance",
        ).length;
        const attachment = {
          ...buildStoredTrailAttachment({
            label: priorCount > 0 ? `Balance payment proof #${priorCount + 1}` : "Balance payment proof",
            type: normalizedProof.startsWith("data:application/pdf") ? "pdf" : "image",
            kind: "balance",
            lineItemId: item.id,
            proofId,
          }),
          ...(firebaseEnabled ? { url: normalizedProof } : {}),
        };
        const entry = buildTrailEntry({
          title: priorCount > 0 ? "Additional balance proof uploaded" : "Balance payment proof uploaded",
          status: item.status,
          payment: "Pending Verification",
          note: `Customer uploaded proof for the remaining balance of ${formatPeso(item.balanceDue ?? 0)}.`,
          attachment,
          lineItemId: item.id,
          lineItemName: lineItemTrailLabel(item),
        });
        entry.at = stampedAt;
        additions.push(entry);
      }

      const updated = {
        ...order,
        notificationSeen: false,
        trail: [...(order.trail ?? []), ...additions],
      };
      ordersRef.current = ordersRef.current.map((row) => (row.id === orderId ? updated : row));

      if (firebaseEnabled) {
        try {
          const saved = await patchCustomerOrderTrail(updated);
          setOrders((prev) => prev.map((o) => (o.id === orderId ? { ...o, ...saved } : o)));
          return saved;
        } catch (error) {
          console.error("[orders] Failed to save balance proof trail:", error);
          throw new Error(error?.message || "Could not submit proof. Please try again.");
        }
      }

      setOrders((prev) => prev.map((o) => (o.id === orderId ? updated : o)));
      return updated;
    };

    const submitRefundDetails = async (orderId, lineItemId, details, customerEmail) => {
      const normalizedEmail = String(customerEmail || "").trim().toLowerCase();
      if (!normalizedEmail) throw new Error("Sign in to submit refund details.");

      const order = ordersRef.current.find((o) => o.id === orderId);
      if (!order || order.email?.toLowerCase() !== normalizedEmail) {
        throw new Error("Order not found.");
      }

      const items = getOrderLineItems(order);
      const item = items.find((entry) => entry.id === lineItemId);
      if (!item || !itemNeedsRefundDetails(item)) {
        throw new Error("Refund details are not required for this item right now.");
      }

      const method = details?.method === "qr" ? "qr" : "bank";
      const noteLines = [];
      let attachment;

      if (method === "qr") {
        if (!details?.qrDataUrl?.startsWith("data:")) {
          throw new Error("Please upload your QR code image.");
        }
        const qrDataUrl = await normalizeProofDataUrl(details.qrDataUrl);
        // Mirror balance proofs: localStorage is only required offline.
        // With Firebase, the data URL rides on the attachment for Storage upload.
        if (!firebaseEnabled) {
          if (!storeRefundProof(orderId, lineItemId, qrDataUrl)) {
            throw new Error("Could not save your QR code. Try a smaller image.");
          }
        } else {
          storeRefundProof(orderId, lineItemId, qrDataUrl);
        }
        attachment = {
          ...buildStoredTrailAttachment({
            label: "Refund QR code",
            type: qrDataUrl.startsWith("data:application/pdf") ? "pdf" : "image",
            kind: "refund",
            lineItemId,
          }),
          // Keep the blob on the attachment so Storage upload can find it even
          // if localStorage lookup by trail entry id misses the refund key.
          ...(firebaseEnabled ? { url: qrDataUrl } : {}),
        };
        noteLines.push("Customer shared a payment QR code for the refund.");
        if (details.note?.trim()) noteLines.push(details.note.trim());
      } else {
        const bankName = details?.bankName?.trim();
        const accountName = details?.accountName?.trim();
        const accountNumber = details?.accountNumber?.trim();
        if (!bankName || !accountName || !accountNumber) {
          throw new Error("Please fill in bank name, account name, and account number.");
        }
        noteLines.push(`Refund to ${bankName} — ${accountName} (${accountNumber}).`);
        if (details.note?.trim()) noteLines.push(details.note.trim());
      }

      const updated = {
        ...order,
        notificationSeen: false,
        refundDetails: {
          ...(order.refundDetails ?? {}),
          [lineItemId]: {
            method,
            bankName: details?.bankName?.trim() || null,
            accountName: details?.accountName?.trim() || null,
            accountNumber: details?.accountNumber?.trim() || null,
            note: details?.note?.trim() || null,
            hasQr: method === "qr",
            submittedAt: new Date().toISOString(),
          },
        },
        trail: [
          ...(order.trail ?? []),
          buildTrailEntry({
            title: "Refund details submitted",
            status: item.status,
            payment: item.payment,
            note: noteLines.join(" "),
            attachment,
            lineItemId,
            lineItemName: lineItemTrailLabel(item),
          }),
        ],
      };

      if (firebaseEnabled) {
        try {
          const saved = await patchCustomerOrderTrail(updated);
          setOrders((prev) => prev.map((o) => (o.id === orderId ? { ...o, ...saved } : o)));
          return saved;
        } catch (error) {
          console.error("[orders] Failed to save refund details:", error);
          throw new Error(error?.message || "Could not submit refund details. Please try again.");
        }
      }

      setOrders((prev) => prev.map((o) => (o.id === orderId ? updated : o)));
      return updated;
    };

    const uploadTrailProof = async (orderId, trailEntryId, dataUrl) => {
      if (!dataUrl?.startsWith("data:")) {
        throw new Error("Please choose an image or PDF file.");
      }

      const normalizedProof = await normalizeProofDataUrl(dataUrl);

      const order = ordersRef.current.find((row) => row.id === orderId);
      if (!order) throw new Error("Order not found.");

      const entry = (order.trail ?? []).find((row) => row.id === trailEntryId);
      if (!entry) throw new Error("Trail entry not found.");

      stageTrailProofBlob(order, entry, normalizedProof);

      const saved = await upsertOrder(order);
      setOrders((current) => current.map((row) => (row.id === saved.id ? { ...row, ...saved } : row)));
      return saved;
    };

    const archiveOrders = (ids) => {
      const idSet = new Set(ids);
      const archivedAt = new Date().toISOString();
      setOrders((prev) => {
        const next = prev.map((order) => (
          idSet.has(order.id) && !order.archivedAt
            ? { ...order, archivedAt }
            : order
        ));
        next.filter((order) => idSet.has(order.id)).forEach((order) => persistOrder(order));
        return next;
      });
    };

    const restoreOrders = (ids) => {
      const idSet = new Set(ids);
      setOrders((prev) => {
        const next = prev.map((order) => (
          idSet.has(order.id) && order.archivedAt
            ? { ...order, archivedAt: null }
            : order
        ));
        next.filter((order) => idSet.has(order.id)).forEach((order) => persistOrder(order));
        return next;
      });
    };

    return {
      placeOrder,
      updateOrder,
      setStatus,
      setPayment,
      setPaymentAndStatus,
      setAllocation,
      addTrailEntry,
      submitBalanceProof,
      submitRefundDetails,
      uploadTrailProof,
      sendOrderStatusEmail,
      sendConsolidatedAllocationEmail,
      saveConsolidatedEmailExtras,
      markOrderSeen,
      markAllOrdersSeen,
      archiveOrders,
      restoreOrders,
    };
  }, [firebaseEnabled]);

  const notificationCount = useMemo(
    () => countUnseenOrderAlerts(orders),
    [orders],
  );

  const value = useMemo(
    () => ({
      orders,
      ordersError,
      ordersReady,
      notificationCount,
      pendingCount: notificationCount,
      ...api,
    }),
    [orders, ordersError, ordersReady, notificationCount, api],
  );

  return <OrdersContext.Provider value={value}>{children}</OrdersContext.Provider>;
}

export function useOrders() {
  const context = useContext(OrdersContext);
  if (!context) throw new Error("useOrders must be used within an OrdersProvider");
  return context;
}

export function getOrdersForEmail(orders, email) {
  if (!email) return [];
  return orders.filter((o) => o.email.toLowerCase() === email.toLowerCase());
}

export { mockOrderEmail, buildTrailEntry };
