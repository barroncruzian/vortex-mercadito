import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.js';

function VideoTile({ name, stream, local = false, muted = false, placeholder = false }) {
  const videoRef = useRef(null);
  useEffect(() => {
    if (!videoRef.current) return;
    videoRef.current.srcObject = stream || null;
    if (stream) videoRef.current.play?.().catch(() => {});
  }, [stream]);
  const initials = String(name || '?').trim().slice(0, 1).toUpperCase();
  return <article className={`call-video-tile${local ? ' is-local' : ''}`}>
    {stream && !placeholder
      ? <video ref={videoRef} autoPlay playsInline muted={muted} />
      : <div className="call-video-placeholder"><span>{initials}</span><small>{placeholder ? 'Cámara apagada' : 'Conectando…'}</small></div>}
    <div className="call-video-name">{name}{local ? ' (tú)' : ''}</div>
  </article>;
}

export default function Calls({ user }) {
  const [rooms, setRooms] = useState([]);
  const [room, setRoom] = useState(null);
  const [participants, setParticipants] = useState([]);
  const [localStream, setLocalStream] = useState(null);
  const [previewStream, setPreviewStream] = useState(null);
  const [remoteStreams, setRemoteStreams] = useState({});
  const [meetingName, setMeetingName] = useState('Reunión de equipo');
  const [joinCode, setJoinCode] = useState('');
  const [micOn, setMicOn] = useState(true);
  const [cameraOn, setCameraOn] = useState(true);
  const [sharing, setSharing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [iceServers, setIceServers] = useState([{ urls: 'stun:stun.l.google.com:19302' }]);
  const [maxParticipants, setMaxParticipants] = useState(4);
  const [hasTurn, setHasTurn] = useState(true);

  const roomRef = useRef(null);
  const streamRef = useRef(null);
  const previewRef = useRef(null);
  const screenStreamRef = useRef(null);
  const outgoingVideoTrackRef = useRef(null);
  const peersRef = useRef(new Map());
  const lastSignalIdRef = useRef(0);
  const signalQueueRef = useRef(Promise.resolve());
  const pollBusyRef = useRef(false);

  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get('meeting');
    if (code) setJoinCode(code.replace(/[^a-z0-9]/gi, '').toUpperCase());
    api('/calls/config').then(c => {
      if (Array.isArray(c.iceServers) && c.iceServers.length) setIceServers(c.iceServers);
      if (Number(c.maxParticipants) > 1) setMaxParticipants(Number(c.maxParticipants));
      setHasTurn(c.hasTurn !== false);
    }).catch(() => {});
  }, []);

  const loadRooms = useCallback(() => api('/calls').then(setRooms).catch(e => setError(e.message)), []);
  useEffect(() => {
    if (room) return;
    loadRooms();
    const timer = setInterval(loadRooms, 8000);
    return () => clearInterval(timer);
  }, [room, loadRooms]);

  const stopLocalMedia = useCallback(() => {
    for (const rec of peersRef.current.values()) {
      try { rec.pc.close(); } catch {}
    }
    peersRef.current.clear();
    try { screenStreamRef.current?.getTracks().forEach(t => t.stop()); } catch {}
    try { streamRef.current?.getTracks().forEach(t => t.stop()); } catch {}
    screenStreamRef.current = null;
    streamRef.current = null;
    previewRef.current = null;
    outgoingVideoTrackRef.current = null;
    setLocalStream(null);
    setPreviewStream(null);
    setRemoteStreams({});
    setParticipants([]);
    setSharing(false);
    setMicOn(true);
    setCameraOn(true);
  }, []);

  useEffect(() => () => {
    const current = roomRef.current;
    if (current?.id) api(`/calls/${current.id}/leave`, { method: 'POST' }).catch(() => {});
    for (const rec of peersRef.current.values()) { try { rec.pc.close(); } catch {} }
    peersRef.current.clear();
    try { screenStreamRef.current?.getTracks().forEach(t => t.stop()); } catch {}
    try { streamRef.current?.getTracks().forEach(t => t.stop()); } catch {}
    roomRef.current = null;
    screenStreamRef.current = null;
    streamRef.current = null;
    previewRef.current = null;
    outgoingVideoTrackRef.current = null;
  }, []);

  const sendSignal = useCallback((targetId, kind, payload) => {
    const current = roomRef.current;
    if (!current?.id) return Promise.resolve();
    const task = signalQueueRef.current.then(() => api(`/calls/${current.id}/signals`, {
      method: 'POST', body: { targetId, kind, payload }
    }));
    signalQueueRef.current = task.catch(e => { setError(e.message); });
    return task;
  }, []);

  const acquireMedia = async () => {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Para usar cámara y micrófono abre Vortex desde una dirección HTTPS de Cloudflare o desde localhost.');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 } }
    });
    streamRef.current = stream;
    previewRef.current = stream;
    outgoingVideoTrackRef.current = stream.getVideoTracks()[0] || null;
    setLocalStream(stream);
    setPreviewStream(stream);
    setMicOn(true);
    setCameraOn(true);
    return stream;
  };

  const activateRoom = (data) => {
    roomRef.current = data;
    setRoom(data);
    setError('');
    setParticipants([{ user_id: user.id, username: user.username }]);
    setRemoteStreams({});
    lastSignalIdRef.current = 0;
    signalQueueRef.current = Promise.resolve();
    const fromUrl = new URLSearchParams(window.location.search).get('meeting');
    if (fromUrl) {
      const clean = new URL(window.location.href);
      clean.searchParams.delete('meeting');
      window.history.replaceState({}, '', clean.toString());
    }
  };

  const createMeeting = async (e) => {
    e?.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    try {
      await acquireMedia();
      const data = await api('/calls', { method: 'POST', body: { name: meetingName.trim() || 'Reunión de equipo' } });
      activateRoom(data);
    } catch (e2) {
      stopLocalMedia();
      setError(e2.message || 'No se pudo crear la reunión.');
    } finally { setBusy(false); }
  };

  const joinMeeting = async (code) => {
    const clean = String(code || '').replace(/[\s-]/g, '').toUpperCase();
    if (!clean) { setError('Escribe el código de la reunión.'); return; }
    if (busy) return;
    setBusy(true); setError('');
    try {
      await acquireMedia();
      const data = await api('/calls/join', { method: 'POST', body: { code: clean } });
      activateRoom(data);
    } catch (e2) {
      stopLocalMedia();
      setError(e2.message || 'No se pudo entrar a la reunión.');
    } finally { setBusy(false); }
  };

  const cleanupRoom = useCallback(() => {
    roomRef.current = null;
    setRoom(null);
    stopLocalMedia();
    loadRooms();
  }, [loadRooms, stopLocalMedia]);

  const leaveMeeting = async (endForAll = false) => {
    const current = roomRef.current;
    if (!current) return;
    setBusy(true);
    try {
      if (endForAll) await api(`/calls/${current.id}/end`, { method: 'POST' });
      else await api(`/calls/${current.id}/leave`, { method: 'POST' });
    } catch (e) { setError(e.message); }
    cleanupRoom();
    setBusy(false);
  };

  // La señalización se intercambia por HTTP; el audio y video viajan entre navegadores con WebRTC.
  useEffect(() => {
    if (!room || !localStream) return undefined;
    let alive = true;

    const ensurePeer = (remoteId, remoteName) => {
      let rec = peersRef.current.get(remoteId);
      if (rec) return rec;
      const pc = new RTCPeerConnection({ iceServers });
      rec = { pc, offered: false, iceReady: false, pendingCandidates: [], remoteCandidates: [] };
      peersRef.current.set(remoteId, rec);
      const audioTracks = streamRef.current?.getAudioTracks() || [];
      const videoTrack = outgoingVideoTrackRef.current;
      const outgoing = new MediaStream([...audioTracks, ...(videoTrack ? [videoTrack] : [])]);
      for (const track of outgoing.getTracks()) pc.addTrack(track, outgoing);
      pc.onicecandidate = (event) => {
        if (!event.candidate) return;
        const candidate = event.candidate.toJSON();
        if (!rec.iceReady) rec.pendingCandidates.push(candidate);
        else sendSignal(remoteId, 'ice', candidate).catch(() => {});
      };
      pc.ontrack = (event) => {
        const remoteStream = event.streams?.[0] || new MediaStream([event.track]);
        if (alive) setRemoteStreams(prev => ({ ...prev, [remoteId]: remoteStream }));
      };
      pc.onconnectionstatechange = () => {
        if (['failed', 'closed'].includes(pc.connectionState) && alive) {
          setRemoteStreams(prev => { const next = { ...prev }; delete next[remoteId]; return next; });
        }
      };
      return rec;
    };

    const publishPendingIce = async (remoteId, rec) => {
      rec.iceReady = true;
      const pending = rec.pendingCandidates.splice(0);
      for (const candidate of pending) await sendSignal(remoteId, 'ice', candidate);
    };

    const acceptRemoteIce = async (rec) => {
      if (!rec.pc.remoteDescription) return;
      const pending = rec.remoteCandidates.splice(0);
      for (const candidate of pending) {
        try { await rec.pc.addIceCandidate(new RTCIceCandidate(candidate)); } catch {}
      }
    };

    const handleSignal = async (signal) => {
      const rec = ensurePeer(signal.sender_id, signal.sender_name);
      const pc = rec.pc;
      if (signal.kind === 'offer') {
        if (pc.signalingState !== 'stable') {
          try { await pc.setLocalDescription({ type: 'rollback' }); } catch {}
        }
        await pc.setRemoteDescription(new RTCSessionDescription(signal.payload));
        await acceptRemoteIce(rec);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await sendSignal(signal.sender_id, 'answer', pc.localDescription.toJSON());
        await publishPendingIce(signal.sender_id, rec);
      } else if (signal.kind === 'answer') {
        if (pc.signalingState === 'have-local-offer') {
          await pc.setRemoteDescription(new RTCSessionDescription(signal.payload));
          await acceptRemoteIce(rec);
        }
      } else if (signal.kind === 'ice') {
        if (pc.remoteDescription) {
          try { await pc.addIceCandidate(new RTCIceCandidate(signal.payload)); } catch {}
        } else rec.remoteCandidates.push(signal.payload);
      }
    };

    const poll = async () => {
      if (!alive || pollBusyRef.current || !roomRef.current) return;
      pollBusyRef.current = true;
      try {
        const data = await api(`/calls/${room.id}/state?after=${lastSignalIdRef.current}`);
        if (!alive) return;
        if (data.status === 'ENDED') {
          setError('La reunión fue finalizada.');
          cleanupRoom();
          return;
        }
        setParticipants(data.participants || []);
        const present = new Set((data.participants || []).map(p => Number(p.user_id)).filter(id => id !== Number(user.id)));
        for (const [id, rec] of peersRef.current.entries()) {
          if (!present.has(Number(id))) {
            try { rec.pc.close(); } catch {}
            peersRef.current.delete(id);
            setRemoteStreams(prev => { const next = { ...prev }; delete next[id]; return next; });
          }
        }
        for (const participant of data.participants || []) {
          const id = Number(participant.user_id);
          if (id === Number(user.id)) continue;
          const rec = ensurePeer(id, participant.username);
          // Solo el usuario con el ID menor inicia la oferta; evita ofertas simultáneas.
          if (Number(user.id) < id && !rec.offered && rec.pc.signalingState === 'stable') {
            rec.offered = true;
            const offer = await rec.pc.createOffer();
            await rec.pc.setLocalDescription(offer);
            await sendSignal(id, 'offer', rec.pc.localDescription.toJSON());
            await publishPendingIce(id, rec);
          }
        }
        for (const signal of data.signals || []) {
          await handleSignal(signal);
          lastSignalIdRef.current = Math.max(lastSignalIdRef.current, Number(signal.id) || 0);
        }
      } catch (e) {
        if (alive && e.status === 401) setError('Tu sesión terminó. Vuelve a iniciar sesión.');
        else if (alive && e.status !== 404) setError(e.message);
      } finally { pollBusyRef.current = false; }
    };

    poll();
    const timer = setInterval(poll, 900);
    return () => { alive = false; clearInterval(timer); };
  }, [room?.id, localStream, iceServers, user.id, cleanupRoom, sendSignal]);

  const toggleMic = () => {
    const next = !micOn;
    streamRef.current?.getAudioTracks().forEach(t => { t.enabled = next; });
    setMicOn(next);
  };
  const toggleCamera = () => {
    const next = !cameraOn;
    streamRef.current?.getVideoTracks().forEach(t => { t.enabled = next; });
    setCameraOn(next);
  };

  const stopScreenShare = async () => {
    const cameraTrack = streamRef.current?.getVideoTracks()[0] || null;
    const screenTrack = screenStreamRef.current?.getVideoTracks()[0];
    if (!screenTrack) return;
    for (const rec of peersRef.current.values()) {
      const sender = rec.pc.getSenders().find(s => s.track?.kind === 'video');
      if (sender) { try { await sender.replaceTrack(cameraTrack); } catch {} }
    }
    try { screenTrack.onended = null; screenStreamRef.current?.getTracks().forEach(t => t.stop()); } catch {}
    screenStreamRef.current = null;
    outgoingVideoTrackRef.current = cameraTrack;
    previewRef.current = streamRef.current;
    setPreviewStream(streamRef.current);
    setSharing(false);
  };

  const shareScreen = async () => {
    if (!navigator.mediaDevices?.getDisplayMedia) { setError('Este navegador no permite compartir pantalla.'); return; }
    try {
      const screen = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 24 } }, audio: false });
      const track = screen.getVideoTracks()[0];
      if (!track) return;
      screenStreamRef.current = screen;
      outgoingVideoTrackRef.current = track;
      for (const rec of peersRef.current.values()) {
        const sender = rec.pc.getSenders().find(s => s.track?.kind === 'video');
        if (sender) await sender.replaceTrack(track);
      }
      const preview = new MediaStream([...screen.getVideoTracks(), ...(streamRef.current?.getAudioTracks() || [])]);
      previewRef.current = preview;
      setPreviewStream(preview);
      setSharing(true);
      track.onended = () => { stopScreenShare(); };
      setError('');
    } catch (e) {
      if (e.name !== 'NotAllowedError') setError(e.message || 'No se pudo compartir la pantalla.');
    }
  };

  const copyInvite = async () => {
    if (!room) return;
    const link = new URL(window.location.href);
    link.searchParams.set('meeting', room.code);
    try {
      await navigator.clipboard.writeText(`Entra a Vortex e inicia sesión para unirte a mi reunión:\n${link.toString()}\nCódigo: ${room.code}`);
      setError('Invitación copiada. Compártela solo con integrantes de tu base de trabajo.');
    } catch { setError(`Código de reunión: ${room.code}`); }
  };

  const isCreator = room && Number(room.created_by) === Number(user.id);
  const canEnd = isCreator || user.role === 'ADMIN';

  return <div className="module-root calls-root">
    <header className="module-header">
      <h1 className="page-title">Videollamadas</h1>
      <p className="page-description">Reúnete por audio y video con integrantes de tu base de trabajo.</p>
    </header>

    {!room ? <>
      <div className="calls-intro notice">
        <strong>Reuniones privadas de Vortex.</strong> Solo pueden entrar usuarios que hayan iniciado sesión y pertenezcan a esta misma base de trabajo. No se graban las llamadas.
      </div>
      <div className="calls-lobby-grid">
        <section className="content-card calls-create-card">
          <div className="company-label">NUEVA REUNIÓN</div>
          <form onSubmit={createMeeting} className="calls-form">
            <label className="field-label" htmlFor="call-name">Nombre de la reunión</label>
            <input id="call-name" className="input-field" value={meetingName} onChange={e => setMeetingName(e.target.value)} maxLength={70} placeholder="Reunión de equipo" />
            <button className="primary-button" type="submit" disabled={busy}>{busy ? 'Preparando cámara…' : 'Crear reunión'}</button>
          </form>
          <div className="calls-hint">Al crearla, el navegador pedirá permiso para usar cámara y micrófono.</div>
        </section>
        <section className="content-card calls-join-card">
          <div className="company-label">UNIRME CON CÓDIGO</div>
          <form className="calls-form" onSubmit={e => { e.preventDefault(); joinMeeting(joinCode); }}>
            <label className="field-label" htmlFor="call-code">Código de reunión</label>
            <input id="call-code" className="input-field calls-code-input" value={joinCode} onChange={e => setJoinCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} maxLength={20} placeholder="Ej. 8F31A0C9B712D4E5" autoComplete="off" />
            <button className="secondary-button" type="submit" disabled={busy}>{busy ? 'Conectando…' : 'Unirme a la reunión'}</button>
          </form>
          <div className="calls-hint">El código solo funciona para cuentas de la misma base de trabajo.</div>
        </section>
      </div>

      <section className="content-card calls-list-card">
        <div className="calls-list-heading">
          <div><div className="company-label">REUNIONES ACTIVAS</div><p className="news-description">Reuniones que están abiertas en tu base de trabajo.</p></div>
          <button className="secondary-button" type="button" onClick={loadRooms}>Actualizar</button>
        </div>
        {rooms.length ? <div className="calls-room-list">{rooms.map(r => <div className="calls-room-row" key={r.id}>
          <div className="calls-room-icon">◉</div>
          <div className="calls-room-info"><strong>{r.name}</strong><span>Creada por {r.creator_name} · {r.participant_count}/{maxParticipants} participantes</span></div>
          <button className="primary-button" type="button" disabled={busy || r.participant_count >= maxParticipants} onClick={() => joinMeeting(r.code)}>Entrar</button>
        </div>)}</div> : <div className="empty-state">No hay reuniones activas por ahora.</div>}
      </section>
    </> : <>
      <section className="content-card live-call-header">
        <div><div className="company-label">REUNIÓN EN CURSO</div><h2>{room.name}</h2><p className="calls-hint">Código: <code>{room.code}</code> · {participants.length}/{maxParticipants} participantes</p></div>
        <button className="secondary-button" type="button" onClick={copyInvite}>Copiar invitación</button>
      </section>
      <section className="live-call-stage">
        <div className="live-call-grid">
          <VideoTile name={user.username} stream={previewStream || localStream} local muted placeholder={!sharing && !cameraOn} />
          {participants.filter(p => Number(p.user_id) !== Number(user.id)).map(p => <VideoTile key={p.user_id} name={p.username} stream={remoteStreams[p.user_id]} />)}
          {participants.length <= 1 && <div className="call-waiting-card"><span>◉</span><strong>Esperando a que se unan…</strong><small>Comparte el código para invitar a tu equipo.</small></div>}
        </div>
        <div className="call-control-bar">
          <button className={`call-control-button${!micOn ? ' is-off' : ''}`} type="button" onClick={toggleMic}><span>{micOn ? '🎙' : '🔇'}</span>{micOn ? 'Silenciar' : 'Activar micrófono'}</button>
          <button className={`call-control-button${!cameraOn ? ' is-off' : ''}`} type="button" onClick={toggleCamera}><span>{cameraOn ? '▣' : '▧'}</span>{cameraOn ? 'Apagar cámara' : 'Activar cámara'}</button>
          <button className={`call-control-button${sharing ? ' is-active' : ''}`} type="button" onClick={sharing ? stopScreenShare : shareScreen}><span>▤</span>{sharing ? 'Dejar de compartir' : 'Compartir pantalla'}</button>
          {canEnd && <button className="call-control-button call-end-all" type="button" disabled={busy} onClick={() => leaveMeeting(true)}><span>■</span>Finalizar para todos</button>}
          <button className="call-control-button call-leave" type="button" disabled={busy} onClick={() => leaveMeeting(false)}><span>☎</span>Salir</button>
        </div>
      </section>
    </>}
    {error && <div className="notice calls-feedback" role="status">{error}</div>}
    <div className="calls-footer-note">Usa auriculares cuando sea posible para reducir el eco. Para habilitar cámara y micrófono, abre la aplicación mediante HTTPS.{!hasTurn && ' Aviso: este servidor no tiene un relevo TURN configurado; quien use datos móviles u otra red puede quedarse en «Conectando…». Consulta LLAMADAS_VORTEX.md.'}</div>
  </div>;
}
