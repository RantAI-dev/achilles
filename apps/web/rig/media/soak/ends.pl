# Prints one JSON line for each signalling connection that ended: who ended it first, and how.
# perl ends.pl <port> <run> [<file of recorded frames> [<receive buffer>]]
# Never print a request line or any payload: the address of such a connection has the token of the join in it.
use strict; use Socket; use Time::HiRes 'time'; $| = 1;
my ($port, $run, $file, $room) = @ARGV; my (%open, %over, $s, $in, $clock);
my $stop = 0; my $v6 = 0;
# A file has, before each frame, its time in ms and its length. The tests use this: it needs no raw socket.
if (($file // '') ne '') {
  open($in, '<:raw', $file) or die "open: $!";
  my $first; $clock = read($in, $first, 8) == 8 ? unpack('Q>', $first) : 0; seek($in, 0, 0);
} else {
  socket($s, 17, SOCK_RAW, unpack('S', pack('n', 3))) or die "socket: $!";
  # Every protocol, because only that shows what goes out. Only TCP reaches this program, the media is UDP:
  # ldh [12]; jeq 0x800, 0, 2; ldb [23]; jeq 6, 3, 4; jeq 0x86dd, 0, 3; ldb [20]; jeq 6, 0, 1; ret 65535; ret 0.
  my $code = pack('SCCL' x 9, 0x28,0,0,12, 0x15,0,2,0x800, 0x30,0,0,23, 0x15,3,4,6, 0x15,0,3,0x86dd, 0x30,0,0,20,
    0x15,0,1,6, 0x06,0,0,65535, 0x06,0,0,0);
  setsockopt($s, SOL_SOCKET, 26, pack('S x![P] P', 9, $code)) or die "filter: $!";
  setsockopt($s, SOL_SOCKET, SO_RCVBUF, 0 + ($room || 4 << 20)); setsockopt($s, SOL_SOCKET, SO_RCVTIMEO, pack('l!l!', 1, 0));
}
sub ms { $in ? $clock : int(time * 1000) }
sub frame {
  my $p;
  if (!$in) { return defined recv($s, $p, 65535, 0) ? $p : undef }
  my $got = read($in, my $head, 12); if (!$got) { $stop = 1; return undef }
  my ($at, $len) = unpack('Q> N', $head); die "short record\n" unless $got == 12 && read($in, $p, $len) == $len;
  $clock = $at; return $p;
}
my $named = ($run // '') =~ /^[\w-]+$/ ? qq(,"run":"$run") : '';
printf qq({"kind":"listening","t":%d%s}\n), ms(), $named;
$SIG{TERM} = $SIG{INT} = sub { $stop = 1 }; my $looked = ms();
sub line { my ($kind, $k, $c, $more) = @_; # $k is "ip:port" of the client
  printf qq({"kind":"%s","t":%d,"ip":"%s","port":%d,"openedAt":%s%s}\n), $kind, ms(), split(/:/, $k), $c ? $c->{t} : 'null', $more // '' }
# What the kernel had no room for, and what is not followed. Reading the number sets it to zero.
sub missed {
  my $now = ms(); my $n = $v6; $v6 = 0;
  if (!$in) { my $got = getsockopt($s, 263, 6) or die "statistics: $!"; $n += (unpack('LL', $got))[1] }
  printf qq({"kind":"missed","from":%d,"t":%d,"packets":%d}\n), $looked, $now, $n if $n; $looked = $now;
  for (keys %over) { delete $over{$_} if $over{$_} < $now - 300_000 }
}
# The bytes of a segment that starts at or before the next expected one, without those already seen.
sub unseen {
  my ($d, $at, $bytes) = @_; my $seen = ($d->{seq} - $at) & 0xffffffff;
  return '' if $seen >= length $bytes;
  $d->{seq} = ($at + length $bytes) & 0xffffffff; return substr($bytes, $seen);
}
sub ahead { my ($d, $at) = @_; my $by = ($at - $d->{seq}) & 0xffffffff; return $by > 0 && $by < 1 << 31 }
while (!$stop) {
  missed() if ms() - $looked >= 10_000;
  my $p = frame(); next unless defined $p && length $p;
  my $ether = unpack('n', substr($p, 12, 2));
  if ($ether == 0x86dd) { # IPv6 is not followed, so a packet of the port counts as missed.
    $v6++ if ord(substr($p, 20, 1)) == 6 && grep { $_ == $port } unpack('nn', substr($p, 54, 4));
    next }
  next unless $ether == 0x800;
  my $ihl = (unpack('C', substr($p, 14, 1)) & 15) * 4; my $len = unpack('n', substr($p, 16, 2));
  my ($sp, $dp, $seq, $ack, $off, $fl) = unpack('nnNNCC', substr($p, 14 + $ihl, 14));
  my $up = $dp == $port; next unless $up || $sp == $port;
  my $ip = inet_ntoa(substr($p, 14 + ($up ? 12 : 16), 4)); my $k = "$ip:" . ($up ? $sp : $dp); my $now = ms();
  if ($up && ($fl & 0x12) == 2) {
    if (my $old = $open{$k}) { next if $old->{syn} == $seq; line('end-not-seen', $k, $old) }
    delete $over{$k}; $open{$k} = {syn => $seq, t => $now, up => $now, bytes => 0, client => {need => 0, seq => ($seq + 1) & 0xffffffff}}; next }
  my $c = $open{$k};
  if (!$c) { line('start-not-seen', $k) unless $over{$k}; $over{$k} = $now; next }
  # SYN and SYN-ACK tell where each side begins, so that a first segment that comes too early is seen as such.
  if (!$up && ($fl & 0x12) == 0x12) { $c->{server} //= {need => 0, seq => ($seq + 1) & 0xffffffff}; next }
  my $skip = $ihl + ($off >> 4) * 4; my $n = $len - $skip; my $side = $up ? 'client' : 'server';
  my $data = $n > 0 ? substr($p, 14 + $skip, $n) : ''; my $how;
  # Frames are followed through the stream. What comes too early waits for the gap before it.
  my $d = $c->{$side} //= {need => 0};
  if ($n > 0) {
    $d->{seq} //= $seq;
    if (ahead($d, $seq)) {
      my $kept = $d->{early}{$seq};
      $d->{early}{$seq} = $data if defined $kept ? length $data > length $kept : keys %{$d->{early}} < 500; $data = '' }
    else {
      $data = unseen($d, $seq, $data);
      my $moved = 1;
      while ($moved) {
        $moved = 0;
        for my $at (keys %{$d->{early} // {}}) {
          next if ahead($d, $at);
          $data .= unseen($d, $at, delete $d->{early}{$at}); $moved = 1 }
      }
    }
  }
  if (!$c->{ws} && $data ne '') {
    # The answer to the upgrade can be cut anywhere, and have the first frame behind it.
    my $head = $up ? '' : ($c->{head} // '') . $data; $data = '';
    $head = '' unless index('HTTP/', substr($head, 0, 5)) == 0;
    my $blank = index($head, "\r\n\r\n");
    if ($blank >= 0) {
      if ($blank <= 16384 && $head =~ /^HTTP\/1\.1 101 /) { $c->{ws} = 1; $data = substr($head, $blank + 4) }
      $head = '' }
    elsif (length $head > 16384) { $head = '' }
    $c->{head} = $head if !$up;
  }
  while ($data ne '') {
    if ($d->{need} > 0) { my $k = $d->{need} < length $data ? $d->{need} : length $data; $d->{need} -= $k; $data = substr($data, $k); next }
    $data = delete($d->{rest}) . $data if defined $d->{rest};
    my $l = length $data > 1 ? ord(substr($data, 1, 1)) : 0; my $m = $l & 128; $l &= 127;
    my $h = 2 + ($l == 126 ? 2 : $l == 127 ? 8 : 0) + ($m ? 4 : 0);
    # A head cut in two waits for the next segment, with the first two bytes of the payload.
    if (length $data < 2 || length $data < $h + ($l < 2 ? $l : 2)) { $d->{rest} = $data; last }
    my $size = $l == 126 ? unpack('n', substr($data, 2, 2)) : $l == 127 ? unpack('Q>', substr($data, 2, 8)) : $l;
    my $b = substr($data, $h, 2); $b ^= substr(substr($data, $h - 4, 4), 0, length $b) if $m && $l;
    my $op = ord($data) & 15;
    $c->{left} = 1 if $up && ($op == 1 || $op == 2) && $l && ord($b) == 0x42; # the client says that it leaves
    if ($op == 8) { $how = 'close'; $c->{code} = unpack('n', $b) if $l >= 2 }
    $data = substr($data, $h); $d->{need} = $size;
  }
  $how //= $fl & 4 ? 'reset' : $fl & 1 ? 'fin' : undef;
  if ($how) {
    printf qq({"kind":"end","t":%d,"ip":"%s","port":%d,"openedAt":%d,"websocket":%s,"by":"%s","how":"%s","code":%s,"saidItLeaves":%s,"clientSilentMs":%d,"bytesFromClient":%d}\n),
      $now, split(/:/, $k), $c->{t}, $c->{ws} ? 'true' : 'false', $side, $how, $c->{code} // 'null', $c->{left} ? 'true' : %{$c->{client}{early} // {}} ? 'null' : 'false', $now - $c->{up}, $c->{bytes};
    delete $open{$k}; $over{$k} = $now; next;
  }
  if ($up) { $c->{up} = $now; $c->{bytes} += $n }
}
missed(); line('open', $_, $open{$_}, ',"websocket":' . ($open{$_}{ws} ? 'true' : 'false')) for sort keys %open;
printf qq({"kind":"over","t":%d}\n), ms();
