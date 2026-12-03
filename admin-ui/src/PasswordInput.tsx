// =============================================================================
// HYDRA-UMC SERVER - Admin UI: PasswordInput.tsx
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
//
// A password field with an eye: hidden at first, one press shows what was typed and the next hides it again. The label of the button says what the next press does,
// in the language of the browser (the eight languages). Every password field of the admin UI uses it (tools/check_password_eye.py fails the build when one does not).
// =============================================================================

import { useState, type InputHTMLAttributes } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { detectLanguage, translate } from './i18n';

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>;

export function PasswordInput({ className, ...input }: Props) {
  const [shown, setShown] = useState(false);
  const language = detectLanguage(null, typeof navigator === 'undefined' ? null : navigator.language);
  const label = translate(language, shown ? 'pw_hide' : 'pw_show');
  return (
    <span className="relative flex items-center">
      <input {...input} type={shown ? 'text' : 'password'} className={`${className ?? ''} w-full pr-9`} />
      <button
        type="button"
        aria-label={label}
        title={label}
        aria-pressed={shown}
        onClick={() => setShown(value => !value)}
        className="absolute right-2 text-slate-500 hover:text-slate-200"
      >
        {shown ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
      </button>
    </span>
  );
}
