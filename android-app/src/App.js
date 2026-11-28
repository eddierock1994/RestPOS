import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, BackHandler, FlatList, Modal, Pressable, SafeAreaView, ScrollView, StatusBar, StyleSheet, Text, TextInput, View } from 'react-native';
import { forgetConnection, readConnection, readPending, request, saveConnection, savePending, serverUrl } from './client';

function Button({ title, onPress, disabled, secondary, danger }) {
  return <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress} style={[styles.button, secondary && styles.secondary, danger && styles.danger, disabled && { opacity: 0.4 }]}><Text style={[styles.buttonText, secondary && { color: '#163c30' }]}>{title}</Text></Pressable>;
}
export default function App() {
  const [connection, setConnection] = useState(null), [initializing, setInitializing] = useState(true);
  const [ip, setIp] = useState(''), [port, setPort] = useState('3000'), [name, setName] = useState(''), [secret, setSecret] = useState('');
  const [bootstrap, setBootstrap] = useState(null), [floor, setFloor] = useState([]), [hallId, setHallId] = useState(null);
  const [tableId, setTableId] = useState(null), [order, setOrder] = useState(null), [kitchen, setKitchen] = useState(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [online, setOnline] = useState(false), [pending, setPending] = useState(null);
  const [connectionSettings, setConnectionSettings] = useState(false), [newIp, setNewIp] = useState(''), [newPort, setNewPort] = useState('3000');
  const [search, setSearch] = useState(''), [category, setCategory] = useState(''), [editing, setEditing] = useState(null), [qty, setQty] = useState('1'), [reason, setReason] = useState('');
  const lock = useRef(false), selected = useRef(null), epoch = useRef(0), refreshNumber = useRef(0), connectionRef = useRef(null);
  selected.current = tableId; connectionRef.current = connection;
  const money = (value) => `${bootstrap?.settings.currencySymbol || '₹'}${Number(value || 0).toFixed(2)}`;
  const hall = floor.find((h) => h.id === hallId) || floor[0];
  const table = floor.flatMap((h) => h.tables.map((t) => ({ ...t, hall_name: h.name }))).find((t) => t.id === tableId);

  useEffect(() => { (async () => {
    try { const [c, p] = await Promise.all([readConnection(), readPending()]); setConnection(c); setPending(p); }
    catch { setError('Stored connection could not be read. Register this device again.'); }
    finally { setInitializing(false); }
  })(); }, []);

  async function refresh(c = connectionRef.current, target = selected.current, quiet = false) {
    if (!c) return;
    const generation = epoch.current, number = ++refreshNumber.current;
    try {
      const [b, f, o, k] = await Promise.all([
        request(c, 'GET', '/api/mobile/bootstrap'), request(c, 'GET', '/api/floor'),
        target ? request(c, 'GET', `/api/tables/${target}/order`) : null,
        target ? request(c, 'GET', `/api/tables/${target}/kot`) : null,
      ]);
      if (epoch.current !== generation || number !== refreshNumber.current) return;
      setBootstrap(b); setFloor(f); setOnline(true);
      if (selected.current === target) { setOrder(o?.order || null); setKitchen(k); }
      if (!quiet) setError('');
    } catch (e) {
      if (epoch.current !== generation || number !== refreshNumber.current) return;
      setOnline(false); setError(e.message);
    }
  }
  useEffect(() => {
    if (!connection) return;
    refresh(connection);
    const timer = setInterval(() => { if (!lock.current && AppState.currentState === 'active') refresh(connection, selected.current, true); }, 5000);
    const listener = AppState.addEventListener('change', (s) => { if (s === 'active' && !lock.current) refresh(connection); });
    return () => { clearInterval(timer); listener.remove(); };
  }, [connection]);
  useEffect(() => {
    if (connection) { setOrder(null); setKitchen(null); setOnline(false); refresh(connection, tableId); }
  }, [tableId]);
  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      if (editing) { if (!busy) setEditing(null); return true; }
      if (tableId) { if (!busy) setTableId(null); return true; }
      return false;
    });
    return () => listener.remove();
  }, [tableId, editing, busy]);

  async function register() {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try {
      const url = serverUrl(ip, port);
      const r = await request({ url }, 'POST', '/api/devices/register', { name: name.trim(), secret });
      const c = { url, token: r.token, device: r.device };
      await saveConnection(c); setSecret(''); setConnection(c);
    } catch (e) { setError(e.message); }
    finally { lock.current = false; setBusy(false); }
  }
  async function deliver(operation) {
    try {
      const r = await request(connection, operation.method, operation.path, operation.body, operation.id);
      await savePending(null); setPending(null); setEditing(null); setError('');
      if (r.message) Alert.alert('Kitchen', `${r.message}${r.jobId ? `. Ticket #${r.jobId}. Check ticket status below.` : ''}`);
      await refresh(connection);
    } catch (e) {
      if (e.status) { await savePending(null); setPending(null); await refresh(connection); }
      setError(e.status === 409 ? `${e.message} Review the refreshed order before making another change.` : e.message);
    }
  }
  async function mutate(method, path, extra = {}, expected = null) {
    if (lock.current || pending || !online) return;
    lock.current = true; setBusy(true);
    // Persist BEFORE sending: a timeout or app restart must retry the same operation ID.
    const operation = { id: `${connection.device.id}-${Date.now()}-${Math.random().toString(36).slice(2)}`, method, path,
      body: { ...extra, orderId: expected ? expected.orderId : order?.id || null, revision: expected ? expected.revision : order?.revision || 0 } };
    try { await savePending(operation); setPending(operation); await deliver(operation); }
    catch (e) { setError(e.message); }
    finally { lock.current = false; setBusy(false); }
  }
  async function retry() {
    if (lock.current || !pending) return;
    lock.current = true; setBusy(true);
    try { await deliver(pending); } catch (e) { setError(e.message); } finally { lock.current = false; setBusy(false); }
  }
  function edit(item, isNew = false) { setEditing({ ...item, isNew, expected: { orderId: order?.id || null, revision: order?.revision || 0 } }); setQty(isNew ? '1' : String(item.qty)); setReason(''); }
  function changeQuantity(step) {
    setQty((value) => {
      const current = Number(value);
      const next = Math.round(((Number.isFinite(current) ? current : 0) + step) * 10000) / 10000;
      return String(Math.min(9999, Math.max(editing?.isNew ? 1 : 0, next)));
    });
  }
  function saveEdit() {
    const n = Number(qty);
    if (!Number.isFinite(n) || n < (editing.isNew ? 0.01 : 0) || n > 9999) return Alert.alert('Quantity', 'Enter a valid quantity up to 9999.');
    mutate(editing.isNew ? 'POST' : 'PATCH', editing.isNew ? `/api/tables/${tableId}/items` : `/api/order-items/${editing.id}`,
      editing.isNew ? { itemId: editing.id, qty: n } : { qty: n, reason: reason.trim() }, editing.expected);
  }
  function openConnection() {
    const match = connection.url.match(/^http:\/\/([^:]+):(\d+)$/);
    setNewIp(match?.[1] || ''); setNewPort(match?.[2] || '3000'); setConnectionSettings(true);
  }
  async function updateConnection() {
    if (lock.current) return;
    lock.current = true; setBusy(true);
    try {
      const c = { ...connection, url: serverUrl(newIp, newPort) };
      await request(c, 'GET', '/api/mobile/bootstrap');
      await saveConnection(c); epoch.current++; setConnection(c); setConnectionSettings(false); setError('');
    } catch (e) { Alert.alert('Connection', e.message); }
    finally { lock.current = false; setBusy(false); }
  }
  function disconnect() {
    Alert.alert('Remove this connection?', pending ? 'An operation has an unknown result. Resolve it using Retry before disconnecting.' : 'The server keeps the device registration. An admin can revoke it. Register with a new unique name to reconnect.',
      pending ? [{ text: 'OK' }] : [{ text: 'Cancel' }, { text: 'Disconnect', style: 'destructive', onPress: async () => {
        epoch.current++; await forgetConnection(); setConnectionSettings(false); setConnection(null); setBootstrap(null); setFloor([]); setTableId(null); setOrder(null); setOnline(false);
      } }]);
  }
  const disabled = busy || !!pending || !online;
  const categories = [...new Set((bootstrap?.menu || []).map((m) => m.category).filter(Boolean))];
  const menu = (bootstrap?.menu || []).filter((m) => m.available && (!category || m.category === category) && `${m.code} ${m.name}`.toLowerCase().includes(search.toLowerCase()));

  if (initializing) return <SafeAreaView style={styles.screen}><ActivityIndicator /></SafeAreaView>;
  return <SafeAreaView style={styles.screen}>
    <StatusBar barStyle="dark-content" backgroundColor="#f3f6f3" />
    <View style={styles.header}><Text style={styles.title}>{bootstrap?.settings.restaurantName || 'Restaurant Orders'}</Text>
      {connection && <Text style={styles.muted}>{bootstrap?.device.name || connection.device.name} · {online ? 'Connected' : 'Disconnected'}</Text>}</View>
    {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    {busy && <ActivityIndicator color="#16634b" />}
    {!connection ? <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
      <Text style={styles.heading}>Register this device</Text><Text style={styles.muted}>Connect to the restaurant Wi-Fi. Enter your waiter name and the server details provided by the owner.</Text>
      <Text style={styles.fieldLabel}>ServerIP</Text>
      <TextInput accessibilityLabel="ServerIP" style={styles.input} placeholder="ServerIP" placeholderTextColor="#56675d" keyboardType="decimal-pad" value={ip} onChangeText={setIp} autoCapitalize="none" />
      <Text style={styles.fieldLabel}>Port</Text>
      <TextInput accessibilityLabel="Port" style={styles.input} placeholder="Port" placeholderTextColor="#56675d" keyboardType="number-pad" value={port} onChangeText={setPort} />
      <Text style={styles.fieldLabel}>Waiter Name</Text>
      <TextInput accessibilityLabel="Waiter Name" style={styles.input} placeholder="Waiter Name" placeholderTextColor="#56675d" value={name} onChangeText={setName} maxLength={50} />
      <Text style={styles.fieldLabel}>passphrase</Text>
      <TextInput accessibilityLabel="passphrase" style={styles.input} placeholder="passphrase" placeholderTextColor="#56675d" secureTextEntry value={secret} onChangeText={setSecret} autoCapitalize="none" />
      <Button title="Register & connect" disabled={busy || !name.trim() || !secret} onPress={register} />
    </ScrollView> : <>
      <View style={styles.row}><Button title={tableId ? '‹ Tables' : 'Refresh'} secondary disabled={busy} onPress={() => tableId ? setTableId(null) : refresh()} /><Button title="Connection" secondary disabled={busy} onPress={openConnection} /></View>
      {pending && <View style={styles.notice}><Text>A previous request has an unknown result. Retry safely before making another change.</Text><Button title="Retry previous request" disabled={busy} onPress={retry} /></View>}
      {!tableId ? <>
        <ScrollView horizontal style={styles.chips} contentContainerStyle={styles.row}>{floor.map((h) => <Button key={h.id} title={h.name} secondary={h.id !== hall?.id} onPress={() => setHallId(h.id)} />)}</ScrollView>
        <FlatList data={hall?.tables || []} numColumns={2} keyExtractor={(t) => String(t.id)} contentContainerStyle={styles.content} ListEmptyComponent={<Text>No tables available. Refresh or ask the owner to configure halls.</Text>}
          renderItem={({ item: t }) => <Pressable accessibilityRole="button" style={[styles.table, t.status !== 'free' && { backgroundColor: '#fff0d0' }]} disabled={busy || !!pending} onPress={() => { setSearch(''); setCategory(''); setTableId(t.id); }}>
            <Text style={styles.heading}>{t.name}</Text><Text>{t.status} · {t.seats} seats</Text><Text>{t.item_count || 0} lines · {money(t.amount)}</Text></Pressable>} />
      </> : <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        <Text style={styles.heading}>{table?.hall_name} / {table?.name}</Text>
        <Text style={styles.muted}>{order ? `Order #${order.id} · revision ${order.revision}` : 'No open order'}</Text>
        {!!order?.waiter && <Text style={styles.muted}>Waiter: {order.waiter}</Text>}
        {(order?.items || []).map((i) => <View style={styles.card} key={i.id}><View style={styles.row}><View style={{ flex: 1, minWidth: 0 }}><Text style={styles.itemName}>{i.name}</Text><Text>{i.code} · {i.qty} × {money(i.price)}</Text></View><View><Button title="Edit" secondary disabled={disabled} onPress={() => edit(i)} /><Button title="Remove" danger disabled={disabled} onPress={() => mutate('DELETE', `/api/order-items/${i.id}`)} /></View></View></View>)}
        {order && <Text style={styles.heading}>Total {money(order.totals.total)}</Text>}
        {(kitchen?.changes || []).map((c) => <Text key={c.id} style={styles.muted}>{c.delta > 0 ? 'ADD' : 'CANCEL'} {Math.abs(c.delta)} × {c.name}</Text>)}
        <Button title={`Send to kitchen (${kitchen?.changes.length || 0} changes)`} disabled={disabled || !order || !kitchen?.changes.length || !bootstrap?.settings.kotEnabled} onPress={() => mutate('POST', `/api/tables/${tableId}/kot`)} />
        {!bootstrap?.settings.kotEnabled && <Text style={styles.error}>Kitchen printing is not enabled. Ask the owner to configure it.</Text>}
        {(kitchen?.jobs || []).slice(0, 5).map((j) => <Text key={j.id} style={['failed', 'uncertain'].includes(j.status) ? styles.error : styles.muted}>KOT #{j.id}: {j.status}{j.error ? ` — ${j.error}` : ''}</Text>)}
        <Text style={styles.heading}>Add items</Text>
        <TextInput accessibilityLabel="Search menu" style={styles.input} placeholder="Search code or name" value={search} onChangeText={setSearch} />
        <ScrollView horizontal contentContainerStyle={styles.row}><Button title="All" secondary={!!category} onPress={() => setCategory('')} />{categories.map((c) => <Button key={c} title={c} secondary={category !== c} onPress={() => setCategory(c)} />)}</ScrollView>
        {menu.map((m) => <View key={m.id} style={[styles.card, styles.menuRow]}>
          <Pressable accessibilityRole="button" accessibilityLabel={`Set quantity for ${m.name}`} disabled={disabled} onPress={() => edit(m, true)} style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.itemName}>{m.name}</Text><Text>{m.code} · {m.category} · {money(m.price)} · {m.is_veg ? 'Veg' : 'Non-veg'}</Text>
          </Pressable>
          <Button title="Add" disabled={disabled} onPress={() => mutate('POST', `/api/tables/${tableId}/items`, { itemId: m.id, qty: 1 })} />
        </View>)}
      </ScrollView>}
    </>}
    <Modal visible={connectionSettings} transparent animationType="slide" onRequestClose={() => !busy && setConnectionSettings(false)}>
      <View style={styles.backdrop}><View style={styles.dialog}>
        <Text style={styles.heading}>Server connection</Text><Text>{connection?.device.name}</Text>
        <TextInput accessibilityLabel="New server IP" style={styles.input} value={newIp} onChangeText={setNewIp} keyboardType="decimal-pad" editable={!busy} />
        <TextInput accessibilityLabel="New server port" style={styles.input} value={newPort} onChangeText={setNewPort} keyboardType="number-pad" editable={!busy} />
        <Button title="Test & save address" disabled={busy} onPress={updateConnection} />
        <Button title="Remove connection" danger disabled={busy} onPress={disconnect} />
        <Button title="Close" secondary disabled={busy} onPress={() => setConnectionSettings(false)} />
      </View></View>
    </Modal>
    <Modal visible={!!editing} transparent animationType="slide" onRequestClose={() => !busy && setEditing(null)}>
      <View style={styles.backdrop}><View style={styles.dialog}>
        <Text style={styles.heading}>{editing?.isNew ? 'Add' : 'Edit'} {editing?.name}</Text>
        <Text>Quantity {editing?.isNew ? '' : '(0 removes the item)'}</Text>
        <View style={styles.quantityRow}>
          <Pressable accessibilityRole="button" accessibilityLabel="Decrease quantity" disabled={disabled || Number(qty) <= (editing?.isNew ? 1 : 0)} onPress={() => changeQuantity(-1)}
            style={({ pressed }) => [styles.quantityButton, (disabled || Number(qty) <= (editing?.isNew ? 1 : 0)) && { opacity: 0.4 }, pressed && { opacity: 0.7 }]}>
            <Text style={styles.quantitySymbol}>−</Text>
          </Pressable>
          <TextInput accessibilityLabel="Quantity" style={[styles.input, styles.quantityInput]} value={qty} onChangeText={setQty} keyboardType="decimal-pad" editable={!busy && !pending} />
          <Pressable accessibilityRole="button" accessibilityLabel="Increase quantity" disabled={disabled || Number(qty) >= 9999} onPress={() => changeQuantity(1)}
            style={({ pressed }) => [styles.quantityButton, (disabled || Number(qty) >= 9999) && { opacity: 0.4 }, pressed && { opacity: 0.7 }]}>
            <Text style={styles.quantitySymbol}>+</Text>
          </Pressable>
        </View>
        {!editing?.isNew && <TextInput accessibilityLabel="Reason for change (optional)" style={styles.input} placeholder="Reason for change (optional)" placeholderTextColor="#56675d" value={reason} onChangeText={setReason} maxLength={300} editable={!busy && !pending} />}
        <Button title="Save to server" disabled={disabled} onPress={saveEdit} /><Button title="Close" secondary disabled={busy} onPress={() => setEditing(null)} />
      </View></View>
    </Modal>
  </SafeAreaView>;
}
const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f3f6f3', paddingTop: StatusBar.currentHeight || 0 },
  header: { padding: 16, backgroundColor: '#fff', borderBottomWidth: 1, borderBottomColor: '#d9e2db' },
  title: { fontSize: 23, fontWeight: '700', color: '#163c30' }, heading: { fontSize: 19, fontWeight: '600', marginVertical: 8, color: '#163c30' },
  muted: { color: '#56675d', marginVertical: 4 }, content: { padding: 14, paddingBottom: 40 },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'nowrap', gap: 8, padding: 6 }, chips: { flexGrow: 0, maxHeight: 64 },
  button: { backgroundColor: '#16634b', borderRadius: 8, paddingHorizontal: 14, paddingVertical: 13, marginVertical: 4 },
  secondary: { backgroundColor: '#e2ebe4' }, danger: { backgroundColor: '#9d2d2d' }, buttonText: { color: '#fff', fontWeight: '600', textAlign: 'center' },
  input: { backgroundColor: '#fff', color: '#163c30', borderWidth: 1, borderColor: '#b9cabe', borderRadius: 8, padding: 13, marginVertical: 7, fontSize: 16 },
  fieldLabel: { color: '#163c30', fontSize: 14, fontWeight: '600', marginTop: 8 },
  quantityRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  quantityInput: { flex: 1, minWidth: 0, textAlign: 'center', color: '#163c30' },
  quantityButton: { width: 52, height: 52, borderRadius: 8, backgroundColor: '#e2ebe4', alignItems: 'center', justifyContent: 'center' },
  quantitySymbol: { fontSize: 28, fontWeight: '600', color: '#163c30' },
  error: { color: '#9a2525', backgroundColor: '#ffeded', padding: 10 }, notice: { backgroundColor: '#fff0ca', padding: 12 },
  table: { flex: 1, margin: 6, padding: 16, borderRadius: 12, backgroundColor: '#dceee0', minHeight: 120, maxWidth: '49%' },
  card: { backgroundColor: '#fff', padding: 13, borderRadius: 8, marginVertical: 5 }, itemName: { fontSize: 17, fontWeight: '600' },
  menuRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  backdrop: { flex: 1, justifyContent: 'center', backgroundColor: '#0008', padding: 20 }, dialog: { backgroundColor: '#f3f6f3', borderRadius: 14, padding: 20 },
});
