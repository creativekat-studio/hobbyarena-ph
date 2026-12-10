import { useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  IconButton,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { alpha, useTheme } from "@mui/material/styles";
import { MONO_FONT } from "../theme.js";
import { PESO } from "./ProductCard.jsx";
import { useAuth } from "../auth/AuthProvider.jsx";
import { useCustomers } from "../lib/customersStore.jsx";
import { useOrders } from "../lib/ordersStore.jsx";
import { useFirebaseData } from "../lib/firebase/config.js";
import { uploadCustomerPayoutFile } from "../lib/firebase/repositories/uploads.js";
import { compressProofFile } from "../lib/imageCompression.js";
import { validateUploadFileSize } from "../lib/uploadLimits.js";
import {
  normalizePayoutMethod,
  normalizePayoutMethods,
  resolvePrimaryPayoutMethod,
} from "../lib/customerPayoutMethods.js";
import { getOrderLineItems, itemNeedsRefundDetails, refundedAmountForLineItem } from "../data/orderWorkflow.js";

const actionSx = {
  fontFamily: MONO_FONT,
  fontSize: "0.72rem",
  fontWeight: 800,
  letterSpacing: 0.4,
  textTransform: "uppercase",
  flexShrink: 0,
  boxShadow: "none",
  "&:hover": { boxShadow: "none" },
};

function draftFrom(method) {
  return {
    bankName: method?.bankName || "",
    accountName: method?.accountName || "",
    accountNumber: method?.accountNumber || "",
    qrUrl: method?.qrUrl || "",
    qrName: method?.qrName || "",
    isPdf: Boolean(method?.isPdf),
  };
}

function ZoomInIcon(props) {
  return (
    <svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" {...props}>
      <path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z" />
      <path d="M12 10h-2v1.5H9V10H7.5V8.5H9V7h1.5v1.5H12z" />
    </svg>
  );
}

function QrSquare({ qrUrl, qrName, isPdf, surfaceBorderColor, onZoom }) {
  const theme = useTheme();
  return (
    <Box
      sx={{
        width: "100%",
        aspectRatio: "1",
        maxHeight: 168,
        position: "relative",
        borderRadius: 1,
        border: "1px solid",
        borderColor: surfaceBorderColor,
        bgcolor: qrUrl && !isPdf ? "#fff" : alpha(theme.palette.text.primary, 0.04),
        overflow: "hidden",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {qrUrl && !isPdf ? (
        <Box component="img" src={qrUrl} alt={qrName || "QR code"} sx={{ width: "100%", height: "100%", objectFit: "contain", p: 0.75 }} />
      ) : (
        <Typography sx={{ fontFamily: MONO_FONT, fontSize: "0.68rem", color: "text.secondary", textAlign: "center", px: 1 }}>
          {isPdf ? "PDF" : "QR thumbnail"}
        </Typography>
      )}
      {qrUrl ? (
        <IconButton
          size="small"
          onClick={onZoom}
          aria-label="Zoom QR code"
          sx={{
            position: "absolute",
            right: 6,
            bottom: 6,
            bgcolor: alpha(theme.palette.background.paper, 0.94),
            border: "1px solid",
            borderColor: surfaceBorderColor,
            boxShadow: "none",
            "&:hover": { bgcolor: "background.paper" },
          }}
        >
          <ZoomInIcon style={{ fontSize: 18 }} />
        </IconButton>
      ) : null}
    </Box>
  );
}

export default function CustomerRefundDetails({
  order,
  item,
  amount,
  active = false,
  embedded = false,
  surfaceBorderColor = "divider",
}) {
  const theme = useTheme();
  const { user } = useAuth();
  const { getCustomerProfile, saveCustomerPayoutMethods } = useCustomers();
  const { submitRefundDetails } = useOrders();
  const firebaseEnabled = useFirebaseData();
  const fileRef = useRef(null);
  const fromItem = item ? itemNeedsRefundDetails(item) : false;
  const profile = getCustomerProfile(user?.email);
  const primary = resolvePrimaryPayoutMethod(profile);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => draftFrom(null));
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [zoomOpen, setZoomOpen] = useState(false);

  if (!fromItem && !active) return null;

  const refundAmount = amount ?? (item
    ? (item.refundAmount ?? refundedAmountForLineItem(item, order?.depositPercent ?? 30))
    : 0);
  const amountLabel = refundAmount > 0 ? PESO.format(refundAmount) : "your payment";
  const showForm = !primary || editing;
  const view = showForm ? draft : draftFrom(primary);

  function patchDraft(patch) {
    setDraft((prev) => ({ ...prev, ...patch }));
    setError("");
  }

  function startEdit() {
    setDraft(draftFrom(primary));
    setEditing(true);
    setError("");
  }

  async function handleQrFile(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/") && file.type !== "application/pdf") {
      setError("Upload an image or PDF of the QR code.");
      return;
    }
    const sizeError = validateUploadFileSize(file);
    if (sizeError) {
      setError(sizeError);
      return;
    }
    setUploading(true);
    setError("");
    try {
      let qrUrl;
      if (firebaseEnabled && user?.uid) {
        try {
          qrUrl = await uploadCustomerPayoutFile(file, user.uid);
        } catch (uploadError) {
          const fallback = await compressProofFile(file);
          if (String(fallback).length > 700000) {
            throw new Error(uploadError?.message || "Could not upload the QR code. Try a smaller image.");
          }
          qrUrl = fallback;
        }
      } else {
        qrUrl = await compressProofFile(file);
      }
      patchDraft({
        qrUrl,
        qrName: file.name,
        isPdf: file.type === "application/pdf" || /\.pdf$/i.test(file.name),
      });
    } catch (err) {
      setError(err?.message || "Could not upload the QR code.");
    } finally {
      setUploading(false);
    }
  }

  async function submit() {
    const bankName = draft.bankName.trim();
    const accountName = draft.accountName.trim();
    const accountNumber = draft.accountNumber.trim();
    const hasBank = Boolean(bankName && accountName && accountNumber);
    const partialBank = Boolean(bankName || accountName || accountNumber) && !hasBank;
    if (partialBank) {
      setError("Fill in bank, account name, and account number.");
      return;
    }
    if (!hasBank && !draft.qrUrl) {
      setError("Add bank details or a QR code first.");
      return;
    }
    const email = String(user?.email || "").trim();
    if (!email) {
      setError("Sign in to save bank or QR details.");
      return;
    }

    setBusy(true);
    setError("");
    try {
      const methods = normalizePayoutMethods(profile?.payoutMethods);
      const nextMethod = normalizePayoutMethod({
        ...(primary || {}),
        id: primary?.id || `payout_${Date.now()}`,
        bankName,
        accountName,
        accountNumber,
        qrUrl: draft.qrUrl,
        qrName: draft.qrName,
        isPdf: draft.isPdf,
        source: "account",
        updatedAt: new Date().toISOString(),
      });
      const next = primary
        ? methods.map((method) => (method.id === primary.id ? nextMethod : method))
        : [...methods, nextMethod];
      await saveCustomerPayoutMethods(email, {
        methods: next,
        primaryPayoutMethodId: nextMethod.id,
        name: user?.displayName || profile?.name,
        uid: user?.uid || profile?.uid,
      });

      const lines = item
        ? [item]
        : (order ? getOrderLineItems(order).filter((entry) => itemNeedsRefundDetails(entry)) : []);
      if (order?.id && lines.length) {
        const method = draft.qrUrl?.startsWith("data:") ? "qr" : "bank";
        if (method === "qr" || hasBank) {
          for (const line of lines) {
            await submitRefundDetails(order.id, line.id, {
              method: method === "qr" ? "qr" : "bank",
              qrDataUrl: draft.qrUrl,
              bankName,
              accountName,
              accountNumber,
            }, email);
          }
        }
      }
      setEditing(false);
    } catch (err) {
      setError(err?.message || "Could not save bank details.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Box
      sx={{
        mb: embedded ? 0 : 1.5,
        p: 1.5,
        borderRadius: 1,
        border: "1px solid",
        borderColor: alpha(theme.palette.warning.main, 0.5),
        bgcolor: alpha(theme.palette.warning.main, 0.08),
      }}
    >
      <Stack direction="row" spacing={1} alignItems="center" justifyContent="space-between">
        <Stack direction="row" spacing={0.75} alignItems="center" sx={{ minWidth: 0 }}>
          <Box sx={{ width: 8, height: 8, borderRadius: "50%", bgcolor: "warning.main", flexShrink: 0 }} />
          <Typography sx={{ fontWeight: 800, fontSize: "0.82rem" }}>
            Refund · {amountLabel}
          </Typography>
        </Stack>
        {showForm ? (
          <Stack direction="row" spacing={1} alignItems="center">
            {primary ? (
              <Button size="small" color="inherit" disabled={busy || uploading} onClick={() => { setEditing(false); setError(""); }} sx={actionSx}>
                Cancel
              </Button>
            ) : null}
            <Button size="small" variant="contained" color="primary" disabled={busy || uploading} onClick={submit} sx={actionSx}>
              {busy ? "Saving…" : "Submit bank details"}
            </Button>
          </Stack>
        ) : (
          <Button size="small" variant="contained" color="primary" onClick={startEdit} sx={actionSx}>
            Update
          </Button>
        )}
      </Stack>
      <Typography sx={{ fontSize: "0.78rem", color: "text.secondary", mt: 0.35, lineHeight: 1.45 }}>
        {showForm
          ? (primary
            ? "Change the account we should refund, then submit. Saved to your account."
            : "Add the account we should refund. These details are saved to your account.")
          : "We will refund on your primary details below:"}
      </Typography>

      {error ? <Alert severity="error" sx={{ mt: 1.25 }}>{error}</Alert> : null}

      {showForm ? (
        <Box
          sx={{
            mt: 1.25,
            p: { xs: 1.5, sm: 2 },
            borderRadius: 1,
            border: "1px solid",
            borderColor: surfaceBorderColor,
            bgcolor: "background.paper",
            display: "flex",
            flexDirection: { xs: "column", sm: "row" },
            alignItems: "stretch",
            gap: 2,
          }}
        >
          <Stack spacing={1.25} sx={{ flex: { sm: "7 1 0" }, minWidth: 0 }}>
            <TextField size="small" fullWidth label="Bank / e-wallet" value={draft.bankName} onChange={(event) => patchDraft({ bankName: event.target.value })} />
            <TextField size="small" fullWidth label="Account name" value={draft.accountName} onChange={(event) => patchDraft({ accountName: event.target.value })} />
            <TextField size="small" fullWidth label="Account number" value={draft.accountNumber} onChange={(event) => patchDraft({ accountNumber: event.target.value })} />
          </Stack>
          <Stack spacing={1} sx={{ flex: { sm: "3 1 0" }, minWidth: 0 }} alignItems="flex-start">
            <QrSquare
              qrUrl={draft.qrUrl}
              qrName={draft.qrName}
              isPdf={draft.isPdf}
              surfaceBorderColor={surfaceBorderColor}
              onZoom={() => setZoomOpen(true)}
            />
            <Button
              size="small"
              variant="contained"
              color="primary"
              disabled={busy || uploading}
              onClick={() => fileRef.current?.click()}
              sx={actionSx}
            >
              {uploading ? "Uploading…" : draft.qrUrl ? "Change QR" : "Upload QR"}
            </Button>
            <input ref={fileRef} type="file" accept="image/*,application/pdf" hidden onChange={handleQrFile} />
          </Stack>
        </Box>
      ) : (
        <Box
          sx={{
            mt: 1.25,
            p: { xs: 1.5, sm: 2 },
            borderRadius: 1,
            border: "1px solid",
            borderColor: surfaceBorderColor,
            bgcolor: "background.paper",
            display: "flex",
            flexDirection: { xs: "column", sm: "row" },
            alignItems: "center",
            justifyContent: "space-between",
            gap: 2,
          }}
        >
          <Stack spacing={0.35} sx={{ flex: { sm: "7 1 0" }, minWidth: 0, alignSelf: "flex-start" }}>
            <Typography sx={{ fontWeight: 800, fontSize: "0.95rem" }}>{view.bankName || "Bank / e-wallet"}</Typography>
            {view.accountName ? <Typography sx={{ fontWeight: 700, mt: 0.75, fontSize: "0.9rem" }}>{view.accountName}</Typography> : null}
            {view.accountNumber ? (
              <Typography sx={{ fontFamily: MONO_FONT, fontSize: "1.05rem", fontWeight: 800, mt: 0.35, letterSpacing: 0.3 }}>
                {view.accountNumber}
              </Typography>
            ) : null}
          </Stack>
          {view.qrUrl ? (
            <Box sx={{ flex: { sm: "3 1 0" }, width: { xs: "100%", sm: "auto" }, maxWidth: { sm: "30%" } }}>
              <QrSquare
                qrUrl={view.qrUrl}
                qrName={view.qrName}
                isPdf={view.isPdf}
                surfaceBorderColor={surfaceBorderColor}
                onZoom={() => setZoomOpen(true)}
              />
            </Box>
          ) : null}
        </Box>
      )}

      <Dialog open={zoomOpen && Boolean(view.qrUrl)} onClose={() => setZoomOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 2, fontWeight: 800 }}>
          QR code
          <Button color="inherit" onClick={() => setZoomOpen(false)} sx={actionSx}>Close</Button>
        </DialogTitle>
        <DialogContent sx={{ display: "flex", justifyContent: "center", pb: 3 }}>
          {view.isPdf ? (
            <Box component="iframe" title="QR code" src={view.qrUrl} sx={{ width: "100%", minHeight: "70vh", border: 0 }} />
          ) : (
            <Box component="img" src={view.qrUrl} alt={view.qrName || "QR code"} sx={{ width: "100%", maxHeight: "70vh", objectFit: "contain" }} />
          )}
        </DialogContent>
      </Dialog>
    </Box>
  );
}
