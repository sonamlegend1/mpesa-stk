const express = require("express");
const axios = require("axios");

const router = express.Router();

// ---- Daraja configuration ----
const DARAJA_ENV = process.env.DARAJA_ENV || "sandbox";
const DARAJA_BASE_URL =
    DARAJA_ENV === "production"
        ? "https://api.safaricom.co.ke"
        : "https://sandbox.safaricom.co.ke";

const {
    //DARAJA_CONSUMER_KEY,
    //DARAJA_CONSUMER_SECRET,
    //DARAJA_SHORTCODE,
    //DARAJA_TILL_NUMBER,
    //DARAJA_PASSKEY,
    //DARAJA_CALLBACK_URL,
    //DARAJA_TRANSACTION_TYPE
} = process.env;

const SHORTCODE = DARAJA_SHORTCODE || "174379";
const TILL_NUMBER = DARAJA_TILL_NUMBER || SHORTCODE;
const TRANSACTION_TYPE = DARAJA_TRANSACTION_TYPE || "CustomerBuyGoodsOnline";

const USD_TO_KES = Number(process.env.USD_TO_KES) || 129.0;
const MIN_AMOUNT_KES = 1;
const MAX_AMOUNT_KES = 1000000;

if (!DARAJA_CONSUMER_KEY || !DARAJA_CONSUMER_SECRET || !DARAJA_PASSKEY) {
    console.warn(
        "Warning: Daraja credentials missing. Set DARAJA_CONSUMER_KEY, DARAJA_CONSUMER_SECRET, and DARAJA_PASSKEY in .env"
    );
}

// ---- In-memory stores (resets when server restarts) ----
const transactionsByRef = new Map();
const refByCheckoutId = new Map();
const balancesByUser = new Map();

// ---- OAuth token cache ----
let cachedToken = null;
let tokenExpiresAt = 0;

function isValidKenyanPhone(phone) {
    return typeof phone === "string" && /^254(7|1)\d{8}$/.test(phone);
}

// Timestamp as YYYYMMDDHHmmss in East Africa Time (UTC+3)
function getDarajaTimestamp() {
    const eatDate = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, "0");

    return (
        eatDate.getUTCFullYear().toString() +
        pad(eatDate.getUTCMonth() + 1) +
        pad(eatDate.getUTCDate()) +
        pad(eatDate.getUTCHours()) +
        pad(eatDate.getUTCMinutes()) +
        pad(eatDate.getUTCSeconds())
    );
}

function generatePassword(shortCode, passkey, timestamp) {
    return Buffer.from(`${shortCode}${passkey}${timestamp}`).toString("base64");
}

async function getAccessToken() {
    if (!DARAJA_CONSUMER_KEY || !DARAJA_CONSUMER_SECRET) {
        throw new Error("Missing DARAJA_CONSUMER_KEY or DARAJA_CONSUMER_SECRET");
    }

    const now = Date.now();
    if (cachedToken && now < tokenExpiresAt) {
        return cachedToken;
    }

    const auth = Buffer.from(
        `${DARAJA_CONSUMER_KEY}:${DARAJA_CONSUMER_SECRET}`
    ).toString("base64");

    const response = await axios.get(
        `${DARAJA_BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
        {
            headers: { Authorization: `Basic ${auth}` },
            timeout: 15000
        }
    );

    const token = response.data.access_token;
    const expiresInSec = Number(response.data.expires_in) || 3599;

    cachedToken = token;
    tokenExpiresAt = now + Math.max(expiresInSec - 60, 30) * 1000;

    return token;
}

function extractCallbackItems(callbackMetadata) {
    const items =
        callbackMetadata && Array.isArray(callbackMetadata.Item)
            ? callbackMetadata.Item
            : [];
    const parsed = {};
    for (const item of items) {
        if (item && item.Name) parsed[item.Name] = item.Value;
    }
    return parsed;
}

function creditMemoryBalance(userId, usdAmount) {
    const current = balancesByUser.get(userId) || 0;
    const updated = Number((current + Number(usdAmount)).toFixed(2));
    balancesByUser.set(userId, updated);
    console.log(
        `Memory balance credited: user=${userId} +$${Number(usdAmount).toFixed(2)} -> $${updated.toFixed(2)}`
    );
    return updated;
}

/* ================= STK PUSH ================= */

router.post("/stk-push", async (req, res) => {
    try {
        if (!DARAJA_PASSKEY) {
            return res.status(500).json({
                success: false,
                message: "Server missing DARAJA_PASSKEY configuration."
            });
        }

        const { phone_number, amount, user_id } = req.body;

        if (!phone_number || !amount) {
            return res.status(400).json({
                success: false,
                message: "Phone number and amount are required"
            });
        }

        const phone = String(phone_number).replace(/\D/g, "");
        if (!isValidKenyanPhone(phone)) {
            return res.status(400).json({
                success: false,
                message: "Invalid phone number. Use format 2547XXXXXXXX or 2541XXXXXXXX."
            });
        }

        const numericAmount = Number(amount);
        if (!Number.isInteger(numericAmount) || numericAmount < MIN_AMOUNT_KES) {
            return res.status(400).json({
                success: false,
                message: `Amount must be a positive whole number (KES), minimum ${MIN_AMOUNT_KES}.`
            });
        }
        if (numericAmount > MAX_AMOUNT_KES) {
            return res.status(400).json({
                success: false,
                message: `Amount exceeds the maximum of KES ${MAX_AMOUNT_KES.toLocaleString()}.`
            });
        }

        const userId = user_id || null;
        if (!userId) {
            return res.status(400).json({
                success: false,
                message: "user_id is required."
            });
        }

        const callbackUrl =
            DARAJA_CALLBACK_URL || "https://yourdomain.com/api/payhero/callback";

        const externalReference = `TXN-${Date.now()}-${Math.random()
            .toString(36)
            .slice(2, 8)
            .toUpperCase()}`;

        const timestamp = getDarajaTimestamp();
        const password = generatePassword(SHORTCODE, DARAJA_PASSKEY, timestamp);
        const accessToken = await getAccessToken();

        const receiverShortCode =
            DARAJA_ENV === "production" && TRANSACTION_TYPE === "CustomerBuyGoodsOnline"
                ? TILL_NUMBER
                : SHORTCODE;

        const payload = {
            BusinessShortCode: SHORTCODE,
            Password: password,
            Timestamp: timestamp,
            TransactionType: TRANSACTION_TYPE,
            Amount: numericAmount,
            PartyA: phone,
            PartyB: receiverShortCode,
            PhoneNumber: phone,
            CallBackURL: callbackUrl,
            AccountReference: "TradeXora",
            TransactionDesc: "Deposit"
        };

        const response = await axios.post(
            `${DARAJA_BASE_URL}/mpesa/stkpush/v1/processrequest`,
            payload,
            {
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    "Content-Type": "application/json"
                },
                timeout: 30000
            }
        );

        const checkoutRequestId = response.data.CheckoutRequestID || null;
        const merchantRequestId = response.data.MerchantRequestID || null;

        const txnRecord = {
            external_reference: externalReference,
            phone,
            user_id: userId,
            amount_kes: numericAmount,
            amount_usd: Number((numericAmount / USD_TO_KES).toFixed(2)),
            business_shortcode: SHORTCODE,
            receiving_till: receiverShortCode,
            status: "PENDING",
            merchant_request_id: merchantRequestId,
            checkout_request_id: checkoutRequestId,
            mpesa_receipt_number: null,
            result_desc: response.data.ResponseDescription || null,
            createdAt: new Date().toISOString()
        };

        transactionsByRef.set(externalReference, txnRecord);
        if (checkoutRequestId) {
            refByCheckoutId.set(checkoutRequestId, externalReference);
        }

        console.log(
            `STK push queued | ref=${externalReference} | shortcode=${SHORTCODE} -> till=${receiverShortCode} | phone=${phone} | amount=${numericAmount}`
        );

        return res.json({
            success: true,
            message:
                response.data.CustomerMessage ||
                "STK Push sent successfully. Check your phone and enter your M-Pesa PIN.",
            data: {
                external_reference: externalReference,
                merchant_request_id: merchantRequestId,
                checkout_request_id: checkoutRequestId,
                business_shortcode: SHORTCODE,
                receiving_till: receiverShortCode,
                status: "PENDING"
            }
        });
    } catch (error) {
        console.error("STK ERROR FULL:", {
            status: error.response ? error.response.status : null,
            data: error.response ? error.response.data : null,
            message: error.message
        });

        const status = error.response ? error.response.status : 500;
        const errorData = (error.response && error.response.data) || {};
        const errorMessage =
            errorData.errorMessage ||
            errorData.ResultDesc ||
            errorData.message ||
            "Payment initiation failed";

        return res.status(status >= 400 && status < 500 ? status : 500).json({
            success: false,
            message: errorMessage
        });
    }
});

/* ================= STATUS POLLING ================= */

router.get("/status/:reference", (req, res) => {
    const lookupKey = req.params.reference;
    const resolvedRef = refByCheckoutId.get(lookupKey) || lookupKey;
    const txn = transactionsByRef.get(resolvedRef);

    if (!txn) {
        return res.status(404).json({
            success: false,
            message: "Transaction not found"
        });
    }

    return res.json({
        success: true,
        data: {
            external_reference: txn.external_reference,
            status: txn.status,
            amount_kes: txn.amount_kes,
            amount_usd: txn.amount_usd,
            balance_usd: balancesByUser.get(txn.user_id) || 0,
            mpesa_receipt_number: txn.mpesa_receipt_number,
            result_desc: txn.result_desc
        }
    });
});

/* ================= DARAJA CALLBACK ================= */

function handleDarajaCallback(req, res) {
    console.log("Daraja Callback:", JSON.stringify(req.body));

    try {
        const stkCallback =
            req.body && req.body.Body && req.body.Body.stkCallback
                ? req.body.Body.stkCallback
                : null;

        if (!stkCallback) {
            return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
        }

        const checkoutRequestId = stkCallback.CheckoutRequestID;
        const resultCode = Number(stkCallback.ResultCode);
        const resultDesc = stkCallback.ResultDesc;
        const status = resultCode === 0 ? "SUCCESS" : "FAILED";

        const ref = refByCheckoutId.get(checkoutRequestId);
        const txn = ref ? transactionsByRef.get(ref) : null;
        const metadata = extractCallbackItems(stkCallback.CallbackMetadata);

        if (txn) {
            if (txn.status !== "PENDING") {
                console.log(
                    `Callback for already-processed txn ${txn.external_reference}, ignoring.`
                );
                return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
            }

            txn.status = status;
            txn.result_code = resultCode;
            txn.result_desc = resultDesc;
            txn.mpesa_receipt_number = metadata.MpesaReceiptNumber || null;
            txn.completedAt = new Date().toISOString();

            console.log(
                `Transaction ${txn.external_reference} (${checkoutRequestId}) marked ${status} | receipt=${metadata.MpesaReceiptNumber || "N/A"}`
            );

            if (status === "SUCCESS" && txn.user_id && txn.amount_usd > 0) {
                creditMemoryBalance(txn.user_id, txn.amount_usd);
            }
        } else {
            console.warn(
                `Callback received for unknown CheckoutRequestID: ${checkoutRequestId}`
            );
        }

        return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    } catch (err) {
        console.error("Callback processing error:", err.message);
        return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    }
}

router.post("/payhero-callback", handleDarajaCallback);
router.post("/callback", handleDarajaCallback);

module.exports = router;
