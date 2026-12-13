import { useState, useRef, useCallback, useEffect, forwardRef, useImperativeHandle } from "react";
import { t } from "@/i18n";
import { getContactNames, searchContacts, type DbContact } from "@/services/db/contacts";
import { parseAddressList } from "@/utils/emailUtils";

interface AddressInputProps {
  label: string;
  fieldId: string;
  addresses: string[];
  onChange: (addresses: string[]) => void;
  placeholder?: string;
  onTabNext?: () => void;
  onExternalDrop?: (email: string, sourceFieldId: string) => void;
}

export interface AddressInputHandle {
  focus: () => void;
}

/**
 * Chip text: the contact's stored name when the DB has one, else the display
 * name the entry carries, else the bare address. Shows "Melki, Benjamin" rather
 * than the raw, quote-laden `"Melki, Benjamin" <benjamin.melki@suez.com>`; the
 * full value stays in the title. The stored name wins so a reply prefilled from
 * a message header shows the name the user gave the contact.
 */
function chipLabel(addr: string, storedNames: Record<string, string>): string {
  const parsed = parseAddressList(addr)[0];
  if (!parsed) return addr;
  return storedNames[parsed.email.toLowerCase()] ?? parsed.name ?? parsed.email;
}

export const AddressInput = forwardRef<AddressInputHandle, AddressInputProps>(
function AddressInput({
  label,
  fieldId,
  addresses,
  onChange,
  placeholder,
  onTabNext,
  onExternalDrop,
}: AddressInputProps, ref) {
  const resolvedPlaceholder = placeholder ?? t("composer.addressInput.addRecipients");
  const [inputValue, setInputValue] = useState("");
  const [suggestions, setSuggestions] = useState<DbContact[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(-1);
  const [isDragOver, setIsDragOver] = useState(false);
  const [storedNames, setStoredNames] = useState<Record<string, string>>({});
  const inputRef = useRef<HTMLInputElement>(null);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useImperativeHandle(ref, () => ({
    focus: () => inputRef.current?.focus(),
  }));

  useEffect(() => {
    if (addresses.length === 0) return;
    let cancelled = false;
    const emails = addresses.map((a) => parseAddressList(a)[0]?.email ?? a);
    getContactNames(emails)
      .then((names) => { if (!cancelled) setStoredNames(names); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [addresses]);

  useEffect(() => {
    return () => {
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, []);

  const handleInputChange = useCallback(
    (value: string) => {
      setInputValue(value);
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
      if (value.length >= 2) {
        searchTimerRef.current = setTimeout(async () => {
          const results = await searchContacts(value, 5);
          setSuggestions(results);
          setShowSuggestions(results.length > 0);
          setSelectedIdx(-1);
        }, 200);
      } else {
        setSuggestions([]);
        setShowSuggestions(false);
      }
    },
    [],
  );

  const addAddress = useCallback(
    (address: string) => {
      const trimmed = address.trim();
      if (trimmed && !addresses.includes(trimmed)) {
        onChange([...addresses, trimmed]);
      }
      setInputValue("");
      setSuggestions([]);
      setShowSuggestions(false);
      inputRef.current?.focus();
    },
    [addresses, onChange],
  );

  const addContact = useCallback(
    (contact: DbContact) => {
      addAddress(contact.display_name ? `${contact.display_name} <${contact.email}>` : contact.email);
    },
    [addAddress],
  );

  const removeAddress = useCallback(
    (index: number) => {
      onChange(addresses.filter((_, i) => i !== index));
    },
    [addresses, onChange],
  );

  const handleDragStart = useCallback(
    (e: React.DragEvent, email: string) => {
      e.dataTransfer.setData("application/melo-address", JSON.stringify({ email, sourceFieldId: fieldId }));
      e.dataTransfer.effectAllowed = "move";
    },
    [fieldId],
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (e.dataTransfer.types.includes("application/melo-address")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
    }
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragOver(false);
      const raw = e.dataTransfer.getData("application/melo-address");
      if (!raw) return;
      const { email, sourceFieldId } = JSON.parse(raw) as { email: string; sourceFieldId: string };
      if (sourceFieldId === fieldId) return;
      onExternalDrop?.(email, sourceFieldId);
    },
    [fieldId, onExternalDrop],
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Tab") {
      e.preventDefault();
      if (showSuggestions && selectedIdx >= 0) {
        addContact(suggestions[selectedIdx]!);
      } else if (inputValue.trim()) {
        addAddress(inputValue);
      }
      onTabNext?.();
      return;
    }
    // A comma only ends a recipient once the input holds an address: commas typed
    // before one belong to a display name ("Melki, Benjamin <b@x>"), and
    // committing there produced a mailbox-less "Melki" chip.
    if (e.key === "Enter" || (e.key === "," && inputValue.includes("@"))) {
      e.preventDefault();
      if (showSuggestions && selectedIdx >= 0) {
        addContact(suggestions[selectedIdx]!);
      } else if (inputValue.trim()) {
        addAddress(inputValue);
      }
    } else if (e.key === "Backspace" && !inputValue && addresses.length > 0) {
      removeAddress(addresses.length - 1);
    } else if (e.key === "ArrowDown" && showSuggestions) {
      e.preventDefault();
      setSelectedIdx((prev) => Math.min(prev + 1, suggestions.length - 1));
    } else if (e.key === "ArrowUp" && showSuggestions) {
      e.preventDefault();
      setSelectedIdx((prev) => Math.max(prev - 1, 0));
    } else if (e.key === "Escape") {
      setShowSuggestions(false);
    }
  };

  return (
    <div className="flex items-start gap-2">
      <span className="text-xs text-text-tertiary pt-1.5 w-12 shrink-0">
        {label}
      </span>
      <div
        className={`flex-1 flex flex-wrap items-center gap-1 min-h-[32px] relative rounded transition-colors ${isDragOver ? "bg-accent-light/30 outline outline-1 outline-accent/40" : ""}`}
        onDragOver={handleDragOver}
        onDragEnter={(e) => { if (e.dataTransfer.types.includes("application/melo-address")) setIsDragOver(true); }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsDragOver(false); }}
        onDrop={handleDrop}
      >
        {addresses.map((addr) => (
          <span
            key={addr}
            draggable
            onDragStart={(e) => handleDragStart(e, addr)}
            className="inline-flex items-center gap-1 bg-accent-light text-accent text-xs px-2 py-0.5 rounded-full cursor-grab active:cursor-grabbing select-none"
            title={addr}
          >
            {chipLabel(addr, storedNames)}
            <button
              onClick={() => onChange(addresses.filter((a) => a !== addr))}
              className="hover:text-text-primary text-[0.625rem] leading-none"
            >
              ×
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          type="text"
          value={inputValue}
          onChange={(e) => handleInputChange(e.target.value)}
          onKeyDown={handleKeyDown}
          spellCheck={false}
          autoComplete="off"
          onBlur={() => {
            // Delay to allow click on suggestion
            if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
            blurTimerRef.current = setTimeout(() => setShowSuggestions(false), 150);
            if (inputValue.trim()) addAddress(inputValue);
          }}
          placeholder={addresses.length === 0 ? resolvedPlaceholder : ""}
          aria-label={label}
          className="flex-1 min-w-[120px] bg-transparent text-sm text-text-primary outline-none placeholder:text-text-tertiary"
        />

        {/* Autocomplete dropdown */}
        {showSuggestions && (
          <div className="absolute top-full left-0 mt-1 w-full bg-bg-primary border border-border-primary rounded-md shadow-lg z-50 py-1">
            {suggestions.map((contact, i) => (
              <button
                key={contact.id}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => addContact(contact)}
                className={`w-full text-left px-3 py-1.5 text-sm hover:bg-bg-hover ${
                  i === selectedIdx ? "bg-bg-hover" : ""
                }`}
              >
                <div className="text-text-primary">
                  {contact.display_name ?? contact.email}
                </div>
                {contact.display_name && (
                  <div className="text-xs text-text-tertiary">
                    {contact.email}
                  </div>
                )}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
});

AddressInput.displayName = "AddressInput";
