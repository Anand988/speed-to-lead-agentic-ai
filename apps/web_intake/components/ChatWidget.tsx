// apps/web_intake/components/ChatWidget.tsx
'use client';

import React, { useState, useEffect, useRef } from 'react';
import { startChatSession, sendChatMessage } from '@/services/chatApi';
import type {
  ChatMetadata,
  Message,
  SlotItem,
  VendorItem,
} from '@/types/chat';

interface ChatWidgetProps {
  initialVertical: string;
  initialMessage: string;
  onClose: () => void;
}

const DEFAULT_STARTER_REPLIES = [
  'Book Immediate Service',
  'Request Custom Quote',
  'Schedule Consultation',
];

const TERMINAL_STATES = new Set([
  'COMPLETED',
  'BOOKING_CONFIRMED',
  'CALLBACK_CONFIRMED',
  'EXPANSION_CAPTURED',
  'CLOSED',
]);

function stripMarkdownAsterisks(text: string): string {
  return text.replace(/\*\*/g, '').replace(/(^|\s)\*([^*]+)\*(?=\s|[.,!?]|$)/g, '$1$2');
}

function isVendorItem(item: unknown): item is VendorItem {
  return (
    typeof item === 'object' &&
    item !== null &&
    'id' in item &&
    'name' in item &&
    typeof (item as VendorItem).name === 'string'
  );
}

function resolveSlotLabel(item: VendorItem | SlotItem | string, index: number): string {
  if (typeof item === 'string') return item;
  if (typeof item.label === 'string' && item.label.trim().length > 0) {
    return item.label.trim();
  }
  if (typeof item.name === 'string' && item.name.trim().length > 0) {
    return item.name.trim();
  }
  if (typeof item.startIso === 'string' && item.startIso.trim().length > 0) {
    return item.startIso.trim();
  }
  return String(index + 1);
}

function isCallbackPhoneStep(metadata?: ChatMetadata): boolean {
  if (!metadata) return false;
  const state = (metadata.state || metadata.step || '').toUpperCase();
  return (
    metadata.uiComponentType === 'CALLBACK_PHONE' ||
    metadata.expectedInputType === 'CALLBACK_PHONE' ||
    state === 'CALLBACK_CAPTURE' ||
    state === 'CALLBACK_PHONE'
  );
}

function isPhoneOnlyStep(metadata?: ChatMetadata): boolean {
  if (!metadata) return false;
  return (
    metadata.uiComponentType === 'CALLBACK_PHONE' ||
    metadata.expectedInputType === 'PHONE' ||
    metadata.expectedInputType === 'CALLBACK_PHONE'
  );
}

function isTerminalStep(metadata?: ChatMetadata): boolean {
  if (!metadata) return false;
  if (metadata.isTerminal) return true;
  const state = (metadata.state || metadata.step || '').toUpperCase();
  return TERMINAL_STATES.has(state);
}

export default function ChatWidget({
  initialVertical,
  initialMessage,
  onClose,
}: ChatWidgetProps) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);

  // Guard ref to strictly prevent duplicate session initialization on re-renders
  const hasInitialized = useRef(false);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (initialVertical && !hasInitialized.current) {
      hasInitialized.current = true;
      initializeWidgetSession(initialMessage);
    }
  }, [initialVertical]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, loading]);

  const initializeWidgetSession = async (seedMessage?: string) => {
    setLoading(true);

    try {
      const cleanedSeed = seedMessage?.trim() || undefined;
      const startData = await startChatSession(initialVertical, cleanedSeed);
      const activeSessionId = startData.sessionId;
      if (activeSessionId) setConversationId(activeSessionId);

      const initialChatHistory: Message[] = [];

      if (cleanedSeed) {
        initialChatHistory.push({
          role: 'user',
          content: cleanedSeed,
        });
      }

      const rawMeta: ChatMetadata = {
        ...(startData.metadata || {}),
        state: startData.metadata?.state ?? startData.state,
      };

      const hasExistingChips =
        (rawMeta.quickReplies && rawMeta.quickReplies.length > 0) ||
        (rawMeta.uiComponentType && rawMeta.uiComponentType !== 'NONE');

      const mergedMetadata: ChatMetadata = {
        ...rawMeta,
        quickReplies:
          !cleanedSeed && !hasExistingChips && !isTerminalStep(rawMeta)
            ? DEFAULT_STARTER_REPLIES
            : rawMeta.quickReplies,
      };

      initialChatHistory.push({
        role: 'assistant',
        content:
          startData.initialMessage ||
          `Hello! Let's get your ${initialVertical} project set up.`,
        metadata: mergedMetadata,
      });

      setMessages(initialChatHistory);
    } catch (err) {
      console.error('API Error:', err);
      setMessages([
        {
          role: 'assistant',
          content: 'Failed to connect to backend orchestration service.',
        },
      ]);
    } finally {
      setLoading(false);
    }
  };

  const handleStartNewBooking = async () => {
    if (loading) return;
    setInput('');
    setConversationId(null);
    setMessages([]);
    await initializeWidgetSession(undefined);
  };

  const submitMessageText = async (rawText: string): Promise<boolean> => {
    const trimmed = rawText.trim();
    if (!trimmed || loading || !conversationId) return false;

    const userMsg: Message = { role: 'user', content: trimmed };
    setMessages((prev) => [...prev, userMsg]);
    setLoading(true);

    try {
      const data = await sendChatMessage(conversationId, trimmed, initialVertical);
      const mergedMetadata: ChatMetadata | undefined = data.metadata
        ? {
            ...data.metadata,
            state: data.metadata.state ?? data.state,
          }
        : data.state
          ? { state: data.state }
          : undefined;

      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: data.reply || 'Processed successfully.',
          metadata: mergedMetadata,
        },
      ]);
      return true;
    } catch (err) {
      console.error('API Error:', err);
      setMessages((prev) => [
        ...prev,
        { role: 'assistant', content: 'Error communicating with server.' },
      ]);
      return false;
    } finally {
      setLoading(false);
    }
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim() || loading || !conversationId) return;
    const text = input;
    setInput('');
    await submitMessageText(text);
  };

  const latestAssistantMessage = [...messages]
    .reverse()
    .find((m) => m.role === 'assistant');
  const latestMetadata = latestAssistantMessage?.metadata;
  const callbackPhoneMode = isCallbackPhoneStep(latestMetadata);
  const phoneOnlyMode = isPhoneOnlyStep(latestMetadata);
  const terminalMode = isTerminalStep(latestMetadata);

  const inputPlaceholder = phoneOnlyMode
    ? 'Enter your 10-digit mobile number...'
    : latestMetadata?.uiComponentType === 'EXPANSION_CAPTURE' || callbackPhoneMode
      ? 'Enter full name and 10-digit mobile number...'
      : latestMetadata?.uiComponentType === 'SLOT_CHIPS'
        ? 'Pick a time slot above or type an option (e.g. 1)...'
        : 'Reply or type an option number (e.g. 1)...';

  return (
    <div className="w-full max-w-sm bg-[#1e293b]/90 border border-slate-700 rounded-2xl p-4 flex flex-col h-[520px] shadow-2xl backdrop-blur">
      <div className="flex items-center justify-between pb-3 border-b border-slate-700 mb-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-200">Active AI Session</h3>
          <span className="text-xs text-emerald-400 font-medium">{initialVertical}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="text-slate-400 hover:text-slate-100 text-xs bg-slate-800 px-2 py-1 rounded-lg"
        >
          Close
        </button>
      </div>

      <div className="flex-1 overflow-y-auto space-y-3 pr-1 text-sm mb-3">
        {messages.map((msg, idx) => {
          const isLatestAssistant =
            msg.role === 'assistant' && idx === messages.length - 1;
          const meta = msg.metadata;
          const slotItems =
            meta?.uiComponentType === 'SLOT_CHIPS' && meta.uiPayload?.length
              ? meta.uiPayload.map((item, sIdx) => ({
                  key:
                    typeof item === 'object' && item !== null && 'id' in item && item.id
                      ? String(item.id)
                      : `slot-${sIdx}`,
                  label: resolveSlotLabel(item, sIdx),
                }))
              : [];

          // Avoid duplicating chips if SLOT_CHIPS already renders the same labels from uiPayload
          const slotLabelSet = new Set(slotItems.map((s) => s.label));
          const remainingQuickReplies = (meta?.quickReplies || []).filter(
            (opt) => !slotLabelSet.has(opt),
          );

          const vendorItems =
            meta?.uiComponentType === 'VENDOR_CARDS' && meta.uiPayload?.length
              ? meta.uiPayload.filter(isVendorItem)
              : [];

          const showCallbackBanner = isCallbackPhoneStep(meta);
          const showExpansionBanner = meta?.uiComponentType === 'EXPANSION_CAPTURE';
          const showTerminalAction = isLatestAssistant && isTerminalStep(meta);

          return (
            <div
              key={msg.id || idx}
              className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
            >
              <div
                className={`max-w-[85%] rounded-xl px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap ${
                  msg.role === 'user'
                    ? 'bg-emerald-600 text-white rounded-br-none'
                    : 'bg-slate-800 text-slate-200 border border-slate-700 rounded-bl-none'
                }`}
              >
                <p>{stripMarkdownAsterisks(msg.content)}</p>

                {/* SLOT_CHIPS: IST Time Slot Selector */}
                {slotItems.length > 0 && (
                  <div className="mt-2.5 pt-2 border-t border-slate-700/80">
                    <div className="text-[10px] uppercase tracking-wider text-emerald-400 font-semibold mb-1.5">
                      Available Slots (IST)
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {slotItems.map((slot, sIdx) => (
                        <button
                          key={slot.key}
                          type="button"
                          onClick={() => submitMessageText(slot.label)}
                          disabled={loading || !isLatestAssistant}
                          className="bg-emerald-950/70 hover:bg-emerald-600 border border-emerald-600/40 text-emerald-100 text-[11px] font-medium px-2.5 py-1 rounded-lg transition disabled:opacity-50 shadow-sm"
                        >
                          {sIdx + 1}. {slot.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* EXPANSION_CAPTURE: Unserviceable Locality Waitlist Banner */}
                {showExpansionBanner && (
                  <div className="mt-2.5 pt-2 border-t border-slate-700/80">
                    <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-200 text-[11px]">
                      <div className="font-semibold text-amber-300 mb-0.5">
                        Area Expansion Waitlist
                      </div>
                      <p className="text-[11px] text-amber-100/90">
                        Share your full name and 10-digit mobile number below so our regional team can notify you when service launches in your area.
                      </p>
                    </div>
                  </div>
                )}

                {/* CALLBACK_PHONE: Callback Number Prompt Banner */}
                {showCallbackBanner && !showExpansionBanner && (
                  <div className="mt-2.5 pt-2 border-t border-slate-700/80">
                    <div className="p-2.5 rounded-lg bg-sky-500/10 border border-sky-500/30 text-sky-200 text-[11px]">
                      <div className="font-semibold text-sky-300 mb-0.5">
                        Callback Request
                      </div>
                      <p className="text-[11px] text-sky-100/90">
                        Enter your 10-digit mobile number below and a specialist will call you back shortly.
                      </p>
                    </div>
                  </div>
                )}

                {/* Quick Reply Option Chips (Starter, Locality, Service, Escalation, Reset, etc.) */}
                {remainingQuickReplies.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mt-2.5 pt-2 border-t border-slate-700/80">
                    {remainingQuickReplies.map((option, optIdx) => (
                      <button
                        key={optIdx}
                        type="button"
                        onClick={() => {
                          if (option.toLowerCase() === 'start new booking') {
                            handleStartNewBooking();
                          } else {
                            submitMessageText(option);
                          }
                        }}
                        disabled={loading || !isLatestAssistant}
                        className="bg-slate-700 hover:bg-emerald-600 text-slate-100 text-[11px] font-medium px-2.5 py-1 rounded-lg transition disabled:opacity-50 shadow-sm"
                      >
                        {option}
                      </button>
                    ))}
                  </div>
                )}

                {/* Dynamic Vendor Cards Rendering (Parity with typing vendor name or ordinal) */}
                {vendorItems.length > 0 && (
                  <div className="flex flex-col gap-2 mt-3 pt-2 border-t border-slate-700/80 w-full">
                    {vendorItems.map((vendor, vIdx) => (
                      <div
                        key={vendor.id}
                        className="p-3 bg-slate-900/90 border border-slate-700 rounded-xl flex flex-col justify-between shadow-sm hover:border-emerald-500/50 transition"
                      >
                        <div className="flex justify-between items-start mb-1">
                          <span className="font-semibold text-slate-100 text-xs">
                            {vIdx + 1}. {vendor.name}
                          </span>
                          {vendor.rating !== undefined && (
                            <span className="bg-amber-500/10 text-amber-400 border border-amber-500/20 text-[10px] px-1.5 py-0.5 rounded font-medium">
                              ★ {vendor.rating}
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-400 mb-2">
                          Locality: {vendor.locality || 'Verified Area Partner'}
                        </p>
                        <button
                          type="button"
                          onClick={() => submitMessageText(vendor.name)}
                          disabled={loading || !isLatestAssistant}
                          className="w-full py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold rounded-lg transition shadow-xs disabled:opacity-50"
                        >
                          Select {vendor.name}
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {/* Payment URL Link */}
                {meta?.paymentUrl && (
                  <div className="mt-2 pt-2 border-t border-slate-700">
                    <a
                      href={meta.paymentUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="block text-center bg-blue-600 hover:bg-blue-500 text-white font-semibold py-1.5 px-3 rounded-lg text-xs transition"
                    >
                      Proceed to Payment Escrow
                    </a>
                  </div>
                )}

                {/* Terminal "Start New Booking" Action */}
                {showTerminalAction && (
                  <div className="mt-2.5 pt-2 border-t border-slate-700/80">
                    <button
                      type="button"
                      onClick={handleStartNewBooking}
                      disabled={loading}
                      className="w-full py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold rounded-lg transition shadow-xs disabled:opacity-50"
                    >
                      Start New Booking
                    </button>
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {loading && (
          <div className="flex justify-start">
            <div className="bg-slate-800 border border-slate-700 text-slate-400 text-xs rounded-xl px-3 py-2 animate-pulse">
              Orchestrating workflow step...
            </div>
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      <form onSubmit={handleSendMessage} className="flex gap-2 pt-2 border-t border-slate-700">
        <input
          type={phoneOnlyMode ? 'tel' : 'text'}
          inputMode={phoneOnlyMode ? 'tel' : 'text'}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={
            terminalMode ? 'Type a new request or click Start New Booking...' : inputPlaceholder
          }
          className="flex-1 px-3 py-2 text-xs rounded-xl border border-slate-700 bg-slate-900 text-slate-100 focus:outline-none focus:ring-1 focus:ring-emerald-500"
        />
        <button
          type="submit"
          disabled={loading || !input.trim()}
          className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-medium text-xs rounded-xl transition disabled:opacity-50"
        >
          Send
        </button>
      </form>
    </div>
  );
}