# Builds screen/ep8_A.json + ep8_B.json (A/B hook test). Episode 8: a supplier promised a credit by email -> the next invoice arrives without it -> agent drafts a polite reminder for approval.
# usage: python3 screen/ep8_build.py '<json cuts {"A":[...],"B":[...]}>'
import json, sys
base = json.load(open('screen/ep7_A.json'))
L = lambda s: f"<span style='direction:ltr;unicode-bidi:isolate;display:inline-block'>{s}</span>"
css = base['css'] + ".miss{color:#ff3b3b;font-weight:900}.track{background:#2ee59d;color:#063}"
hooks = {
 'A': dict(title=["הזיכוי מהספק?", "הסוכן לא שוכח"],
   html="<div class='mid' style='color:#111'>הספק הבטיח זיכוי</div><div class='big' style='color:#111;font-size:150px;--d:.5s'>ובחשבונית?<br>כלום.</div>", bg="#ffcf5a"),
 'B': dict(title=["הזיכוי מהספק?", "חזר אליכם"],
   html="<div class='big' style='--d:.05s'>" + L('620 ₪') + "</div><div class='mid acc' style='--d:.45s'>שהספק הבטיח</div><div class='mid' style='--d:1.1s'>חזרו אליכם. בלי לרדוף.</div>", bg="#ff5a1f"),
}
body = [
 ("#1638ff", None, "<div class='mid'>ככה זה עובד</div><div class='mid acc' style='--d:.35s'>עם סוכן בינה מלאכותית</div>"),
 ("#07070c", "grid", "<div class='live'><span class='rec' style='background:#2ee59d'></span>מייל מהספק</div><div class='tr'>"
   "<div class='ln' style='--d:.1s'><b>נושא ·</b> הארגזים שהגיעו פגומים</div>"
   f"<div class='ln' style='--d:.7s'><b>הספק ·</b> סליחה על זה, <mark>נזכה אתכם ב-{L('620 ₪')}</mark></div>"
   "<div class='ln' style='--d:1.3s'><b>מתי ·</b> בחשבונית הבאה</div></div>"
   "<div class='chips' style='--d:1.9s'><div class='cp'><small>זיכוי צפוי</small><b>" + L('620 ₪') + "</b></div><div class='cp'><small>נשמר</small><b>✓ במעקב</b></div></div>"),
 ("#07070c", "grid", "<div class='q'><h3>חשבונית חדשה " + L('#2291') + "<span>נכנסה</span></h3>"
   "<div class='rowc' style='--d:.3s'><span>סחורה</span><b>" + L('4,180 ₪') + "</b></div>"
   "<div class='rowc' style='--d:.8s'><span>זיכוי מובטח</span><b class='miss'>לא מופיע</b></div></div>"
   "<div class='red' style='--d:1.5s'>חסר זיכוי של " + L('620 ₪') + "</div>"),
 ("#ff5a1f", None, "<div class='q'><h3>הודעה לספק<span>טיוטה</span></h3>"
   "<div class='qr' style='--d:.4s'><span style='direction:rtl'>שלום, בחשבונית " + L('#2291') + " חסר הזיכוי</span></div>"
   "<div class='qr' style='--d:1.0s'><span style='direction:rtl'>של " + L('620 ₪') + " שסיכמנו במייל.</span></div>"
   "<div class='qr qt' style='--d:1.6s'><span style='direction:rtl'>נשמח לחשבונית מתוקנת 🙏</span></div></div><div class='send' style='--d:2.4s'>✓ מוכן לאישור שלכם</div>"),
 ("#07070c", "grid", "<div class='mid'>אתם רק מאשרים</div><div class='btn' style='--d:.4s'>אישור ושליחה</div><div class='stamp' style='--d:1.5s'>נשלח לספק ✓</div>"),
 ("#e8a917", None, "<div class='bgfx gold'></div><div class='mid' style='color:#2a1a00'>שלחו לבעל עסק</div><div class='big gbig' style='font-size:120px!important;--d:.4s'>שעובד<br>עם ספקים</div>"),
]
cuts = json.loads(sys.argv[1])
for v, h in hooks.items():
    c = cuts[v]; sc = [dict(t=c[0], len=round(c[1]-c[0], 2), bg=h['bg'], html=h['html'])]
    for i, (bg, fx, html) in enumerate(body):
        s = dict(t=c[i+1], len=round(c[i+2]-c[i+1], 2), bg=bg, html=html)
        if fx: s['fx'] = fx
        sc.append(s)
    json.dump(dict(title=h['title'], end=["רוצים כזה", "בעסק שלכם?"], css=css, scenes=sc, dur=c[-1], series="ככה זה עובד", ep=8),
              open(f'screen/ep8_{v}.json', 'w'), ensure_ascii=False)
print('ok')
