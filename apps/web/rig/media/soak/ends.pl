# Prints one JSON line for each signalling connection that ended: who ended it first, and how. perl ends.pl <port>
# Never print a request line or any payload: the address of such a connection has the token of the join in it.
use strict; use Socket; use Time::HiRes 'time'; $| = 1;
my ($port, $room) = @ARGV; my (%open, %over);
socket(my $s, 17, SOCK_RAW, unpack('S', pack('n', 3))) or die "socket: $!";
# Every protocol, because only that shows what goes out. Only TCP reaches this program, the media is UDP:
# ldh [12]; jeq 0x800, 0, 3; ldb [23]; jeq 6, 0, 1; ret 65535; ret 0.
my $code = pack('SCCL' x 6, 0x28,0,0,12, 0x15,0,3,0x800, 0x30,0,0,23, 0x15,0,1,6, 0x06,0,0,65535, 0x06,0,0,0);
setsockopt($s, SOL_SOCKET, 26, pack('S x![P] P', 6, $code)) or die "filter: $!";
setsockopt($s, SOL_SOCKET, SO_RCVBUF, 0 + ($room || 4 << 20)); setsockopt($s, SOL_SOCKET, SO_RCVTIMEO, pack('l!l!', 1, 0));
print qq({"kind":"listening","t":${\int(time*1000)}}\n);
my $stop = 0; $SIG{TERM} = $SIG{INT} = sub { $stop = 1 }; my $looked = time;
sub line { my ($kind, $k, $c, $more) = @_; # $k is "ip:port" of the client
  printf qq({"kind":"%s","t":%d,"ip":"%s","port":%d,"openedAt":%s%s}\n), $kind, time * 1000, split(/:/, $k), $c ? $c->{t} : 'null', $more // '' }
# What the kernel had no room for. Reading the number sets it to zero.
sub missed {
  my $now = time; my $got = getsockopt($s, 263, 6) or die "statistics: $!"; my $n = (unpack('LL', $got))[1];
  printf qq({"kind":"missed","from":%d,"t":%d,"packets":%d}\n), $looked * 1000, $now * 1000, $n if $n; $looked = $now;
  for (keys %over) { delete $over{$_} if $over{$_} < $now - 300 }
}
while (!$stop) {
  missed() if time - $looked >= 10;
  defined recv($s, my $p, 65535, 0) or next;
  my $ihl = (unpack('C', substr($p, 14, 1)) & 15) * 4; my $len = unpack('n', substr($p, 16, 2));
  my ($sp, $dp, $seq, $ack, $off, $fl) = unpack('nnNNCC', substr($p, 14 + $ihl, 14));
  my $up = $dp == $port; next unless $up || $sp == $port;
  my $ip = inet_ntoa(substr($p, 14 + ($up ? 12 : 16), 4)); my $k = "$ip:" . ($up ? $sp : $dp); my $now = int(time * 1000);
  if ($up && ($fl & 0x12) == 2) {
    if (my $old = $open{$k}) { next if $old->{syn} == $seq; line('end-not-seen', $k, $old) }
    delete $over{$k}; $open{$k} = {syn => $seq, t => $now, up => $now, bytes => 0}; next }
  my $c = $open{$k};
  if (!$c) { line('start-not-seen', $k) unless $over{$k} || $fl & 4; $over{$k} = time; next }
  my $skip = $ihl + ($off >> 4) * 4; my $n = $len - $skip; my $side = $up ? 'client' : 'server';
  my $data = $n > 0 ? substr($p, 14 + $skip, $n) : ''; my $how;
  # Frames are followed through the stream. What comes too early waits for the gap before it.
  my $d = $c->{$side} //= {need => 0};
  if ($n > 0) {
    my $new = defined $d->{seq} ? ($seq - $d->{seq}) & 0xffffffff : 0;
    if ($new >= 1 << 31) { $data = '' } # sent again
    elsif ($new > 0) { $d->{early}{$seq} = $data if keys %{$d->{early}} < 500; $data = '' }
    else {
      $d->{seq} = ($seq + $n) & 0xffffffff;
      while (defined(my $next = delete $d->{early}{$d->{seq}})) { $data .= $next; $d->{seq} = ($d->{seq} + length $next) & 0xffffffff }
    }
  }
  if (!$c->{ws} && $data ne '') {
    # The answer to the upgrade can have the first frame behind it.
    if (!$up && $data =~ /^HTTP\/1\.1 101 .*?\r\n\r\n/s) { $c->{ws} = 1; $data = substr($data, $+[0]) } else { $data = '' }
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
    delete $open{$k}; $over{$k} = time; next;
  }
  if ($up) { $c->{up} = $now; $c->{bytes} += $n }
}
missed(); line('open', $_, $open{$_}) for sort keys %open;
print qq({"kind":"over","t":${\int(time * 1000)}}\n);
